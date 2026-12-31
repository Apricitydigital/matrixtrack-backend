const pool = require('../config/db');
const { randomUUID } = require('crypto');
const hierarchy = require('../utils/leaveHierarchy');
const { capabilities } = require('../utils/selfAttendancePunchCutoff');
const { todayIST } = require('../utils/selfAttendanceWeeklyOff');
const { sendPushToSelfAttendances } = require('../utils/selfAttendancePushService');
const { logAttendance } = require('../utils/attendanceLogger');

// shortcut: one office day (9:30 to 6:30) for everyone, move to per-person shifts if other timings need half days.
const DAY_START = '09:30', HALF_DAY_BEFORE = '17:30';
const REVIEW_DAYS = 2; // A half day is often asked for on the day itself, so approvers get extra days.
const COLUMNS = "h.*,h.requested_date::text AS requested_date,to_char(h.at_time,'HH24:MI') AS at_time,'HALF_DAY' AS leave_type";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

async function push(notices) {
  for (const regular of [false, true]) {
    const rows = notices.filter(n => !!n.regular === regular);
    if (rows.length) try { await sendPushToSelfAttendances(rows, regular); } catch (e) { console.warn('[Half day push]', e.message); }
  }
}
async function tell(db, person, title, message, metadata) {
  return (await db.query(`INSERT INTO self_attendance_notifications(self_attendance_id,type,title,message,metadata)
    VALUES($1,'half-day',$2,$3,$4) RETURNING *`, [person, title, message, metadata])).rows[0];
}
async function tellApprovers(db, row, count = 1) {
  const name = (await db.query('SELECT full_name FROM self_attendance_employees WHERE id=$1', [row.self_attendance_id])).rows[0].full_name;
  const notices = [];
  const message = `${name} asked for a half day on ${row.requested_date}${count > 1 ? ` and ${count - 1} more date${count > 2 ? 's' : ''}` : ''}, ${row.half === 'first' ? 'leaving' : 'arriving'} at ${row.at_time}.`;
  const metadata = { request_id: row.id, batch_id: row.batch_id, stage: row.approval_stage, kind: 'team-leave' };
  for (const p of row.approval_chain.steps[0].approvers) {
    notices.push(p.kind === 'self_attendance' ? await tell(db, p.id, 'Half day awaiting review', message, metadata)
      : { self_attendance_id: p.id, regular: true, type: 'half-day', title: 'Half day awaiting review', message, metadata });
  }
  return notices;
}
// Closed when anyone opens half days, so no scheduled job is needed.
async function closeExpired() {
  const { rows } = await pool.query(`UPDATE self_attendance_half_days SET status='rejected',approval_stage='rejected',auto_rejected_at=NOW(),reviewed_at=NOW(),
    review_note='Closed automatically: not approved in time.' WHERE status='pending' AND requested_date < $1::date - ${REVIEW_DAYS}
    RETURNING id,self_attendance_id,requested_date::text AS requested_date`, [todayIST()]);
  const notices = [];
  for (const row of rows) notices.push(await tell(pool, row.self_attendance_id, 'Half day not approved', `Your half day for ${row.requested_date} was closed because it was not approved in time.`, { request_id: row.id }));
  await push(notices);
}
const endpoint = handler => async (req, res) => {
  try {
    if (req.leaveActor) await hierarchy.person(pool, req.leaveActor);
    await closeExpired();
    await handler(req, res);
  } catch (error) {
    if (!error.status) console.error('[HalfDay]', error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to process the half day request.' });
  }
};
async function transaction(handler) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const result = await handler(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

const requestHalfDay = endpoint(async (req, res) => {
  const employee = req.self_attendance.self_attendance_id, { dates, half, time } = req.body || {};
  const reason = String(req.body?.reason || '').trim();
  if (!Array.isArray(dates) || !dates.length || dates.length > 31 || new Set(dates).size !== dates.length || dates.some(d => !validDate(d) || d < todayIST())) fail('Choose up to 31 different dates, today or later.');
  if (!['first', 'second'].includes(half)) fail('Choose the first or second half.');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || time <= DAY_START || time >= HALF_DAY_BEFORE) fail('Choose a time after 9:30 am and before 5:30 pm.');
  if (!reason || reason.length > 2000) fail('Enter a reason under 2000 characters.');
  const { rows, notices } = await transaction(async client => {
    if (!(await client.query('SELECT 1 FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE FOR UPDATE', [employee])).rows.length) fail('Employee is inactive or unavailable.', 403);
    const chain = await hierarchy.resolve(client, employee);
    chain.steps = chain.steps.slice(0, 1); // Unlike leave, the first approver's decision is final.
    if (!hierarchy.ready(chain)) fail('Your approval hierarchy is incomplete. Ask your administrator to map an active approver.', 409);
    const saved = [], batch = randomUUID();
    for (const date of [...dates].sort()) {
      const blocked = (await client.query(`SELECT self_attendance_is_week_off($1,$2::date) AS week_off,
        EXISTS(SELECT 1 FROM self_attendance_half_days WHERE self_attendance_id=$1 AND requested_date=$2 AND status IN ('pending','approved')) AS half_day,
        EXISTS(SELECT 1 FROM self_attendance_leave_requests WHERE self_attendance_id=$1 AND requested_date=$2 AND status IN ('pending','approved')) AS on_leave,
        EXISTS(SELECT 1 FROM self_attendance_records WHERE self_attendance_id=$1 AND date=$2 AND punch_out IS NOT NULL) AS punched_out`, [employee, date])).rows[0];
      if (blocked.week_off) fail(`${date}: This is your week off.`);
      if (blocked.half_day) fail(`${date}: You already have a half day request.`, 409);
      if (blocked.on_leave) fail(`${date}: You already have a leave request.`, 409);
      if (blocked.punched_out) fail(`${date}: You have already punched out.`, 409);
      saved.push((await client.query(`INSERT INTO self_attendance_half_days AS h(self_attendance_id,requested_date,half,at_time,reason,approval_stage,approval_route,approval_chain,batch_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING ${COLUMNS}`, [employee, date, half, time, reason, chain.route === 'hod' ? 'pending_hod' : 'pending_pm', chain.route, JSON.stringify(chain), batch])).rows[0]);
    }
    return { rows: saved, notices: await tellApprovers(client, saved[0], saved.length) };
  });
  await push(notices);
  for (const row of rows) logAttendance('Half day requested', { kind: 'self', personId: employee, date: row.requested_date, by: { selfId: employee } });
  res.json({ success: true, message: 'Half day sent for approval.', data: rows });
});

const getMyHalfDays = endpoint(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM self_attendance_half_days h WHERE h.self_attendance_id=$1
    ORDER BY h.requested_date DESC,h.requested_at DESC LIMIT 100`, [req.self_attendance.self_attendance_id]);
  res.json({ success: true, data: rows });
});

const cancelHalfDay = endpoint(async (req, res) => {
  if (!UUID.test(req.params.id)) fail('Invalid request.');
  const employee = req.self_attendance.self_attendance_id;
  const { rows } = await pool.query(`UPDATE self_attendance_half_days AS h SET status='cancelled',approval_stage='cancelled',reviewed_at=NOW()
    WHERE h.id=$1 AND h.self_attendance_id=$2 AND h.status='pending' RETURNING ${COLUMNS}`, [req.params.id, employee]);
  if (!rows.length) fail('Only your own pending request can be cancelled.', 409);
  logAttendance('Half day cancelled', { kind: 'self', personId: employee, date: rows[0].requested_date, by: { selfId: employee } });
  res.json({ success: true, data: rows[0] });
});

const getTeamHalfDays = endpoint(async (req, res) => {
  const reviewer = hierarchy.actor(req), status = String(req.query.status || '');
  if (status && !['pending', 'approved', 'rejected'].includes(status)) fail('Choose a valid status.');
  const caps = reviewer.kind === 'self_attendance' ? await capabilities(pool, reviewer.id) : {};
  const { rows } = await pool.query(`SELECT ${COLUMNS},p.full_name,p.emp_code,w.ward_name AS site_name
    FROM self_attendance_half_days h JOIN self_attendance_employees p ON p.id=h.self_attendance_id LEFT JOIN wards w ON w.ward_id=p.kothi_id
    WHERE h.status<>'cancelled' AND ($1='' OR h.status=$1) AND (h.approval_chain @> $2::jsonb
      OR ($3::uuid IS NOT NULL AND EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$3 AND s.kothi_id=p.kothi_id)))
    ORDER BY h.requested_date DESC,h.requested_at DESC LIMIT 200`,
  [status, JSON.stringify({ steps: [{ approvers: [{ kind: reviewer.kind, id: reviewer.id }] }] }), caps.can_view ? reviewer.id : null]);
  const data = [];
  for (const row of rows) data.push({ ...row, can_review: await hierarchy.canReview(pool, row, reviewer, reviewer.kind === 'self_attendance' ? caps : undefined) });
  res.json({ success: true, data });
});

const reviewHalfDay = endpoint(async (req, res) => {
  const reviewer = hierarchy.actor(req), decision = req.body?.decision, note = String(req.body?.note || '').trim();
  if (!UUID.test(req.params.id)) fail('Invalid request.');
  if (!['allow', 'reject'].includes(decision) || note.length > 2000 || (decision === 'reject' && !note)) fail('Choose allow or reject, and give a reason for rejection.');
  const { row, notices } = await transaction(async client => {
    const before = (await client.query(`SELECT ${COLUMNS} FROM self_attendance_half_days h WHERE h.id=$1 FOR UPDATE`, [req.params.id])).rows[0];
    if (!before || !await hierarchy.canReview(client, before, reviewer)) fail('This request is not awaiting your approval.', 403);
    const chain = before.approval_chain, status = decision === 'reject' ? 'rejected' : 'approved', stage = decision === 'reject' ? 'rejected' : 'accepted';
    chain.steps[0].decision = { decision, actor: await hierarchy.person(client, reviewer), note: note || null, at: new Date().toISOString() };
    const after = (await client.query(`UPDATE self_attendance_half_days AS h SET status=$2,approval_stage=$3,approval_chain=$4::jsonb,reviewed_at=NOW(),review_note=$5
      WHERE h.id=$1 RETURNING ${COLUMNS}`, [before.id, status, stage, JSON.stringify(chain), note || null])).rows[0];
    return { row: after, notices: [await tell(client, after.self_attendance_id, 'Half day update', `Your half day for ${after.requested_date} was ${status}.`, { request_id: after.id })] };
  });
  await push(notices);
  logAttendance(`Half day ${row.status}`, { kind: 'self', personId: row.self_attendance_id, date: row.requested_date, by: reviewer.kind === 'self_attendance' ? { selfId: reviewer.id } : { userId: reviewer.userId } });
  res.json({ success: true, data: row });
});

module.exports = { requestHalfDay, getMyHalfDays, cancelHalfDay, getTeamHalfDays, reviewHalfDay, closeExpired };
