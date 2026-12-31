const fs = require('fs');
const path = require('path');
const pool = require('../config/db');
const { ensureSchema: ensureFollowupSchema } = require('./punchoutAccountability');
const { sendPushToSelfAttendances } = require('./selfAttendancePushService');
const { normalizeMessageSettings, chooseMessage } = require('./siteReminderMessages');
let ready;
async function ensureSchema() {
  if (!ready) ready = (async () => {
    await ensureFollowupSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('site-attendance-reminder-schema'))");
      await client.query(fs.readFileSync(path.join(__dirname, '../db/migrations/20261208_site_attendance_reminders.sql'), 'utf8'));
      await client.query(fs.readFileSync(path.join(__dirname, '../db/migrations/20261209_site_reminder_messages.sql'), 'utf8'));
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  })().catch(e => { ready = null; throw e; });
  return ready;
}
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const locationSql = 'FROM wards w LEFT JOIN sectors sec ON sec.sector_id=w.sector_id LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,sec.zone_id) LEFT JOIN cities c ON c.city_id=z.city_id';
function validateSettings(body) {
  for (const field of ['punch_in_enabled','punch_out_enabled']) if (typeof body[field] !== 'boolean') fail('Choose whether each reminder is enabled.');
  for (const field of ['punch_in_time','punch_out_time']) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body[field] || '')) fail('Enter reminder times in HH:MM format (IST).');
  if (!Object.hasOwn(body, 'expected_updated_at')) fail('Refresh the site before saving.', 409);
  return body;
}
function siteId(raw) {
  if (!/^\d+$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 2147483647) fail('Invalid site.');
  return Number(raw);
}
async function assertSite(db, id, cities, lock = false) {
  const row = (await db.query(`SELECT w.ward_id ${locationSql} WHERE w.ward_id=$1 AND ($2::int[] IS NULL OR c.city_id=ANY($2)) ${lock ? 'FOR UPDATE OF w' : ''}`, [id, cities])).rows[0];
  if (!row) fail('Site not found or outside assigned city access.', 404);
}
async function saveSettings(id, body, actor, cities) {
  validateSettings(body);
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertSite(client, id, cities, true);
    const before = (await client.query('SELECT *,updated_at::text version FROM site_attendance_reminder_settings WHERE site_id=$1', [id])).rows[0];
    if ((body.expected_updated_at ?? null) !== (before?.version ?? null)) fail('This site changed. Refresh before saving.', 409);
    const messageSettings = normalizeMessageSettings(body.message_settings ?? {},normalizeMessageSettings(before?.message_settings ?? {}));
    await client.query(`INSERT INTO site_attendance_reminder_settings(site_id,punch_in_enabled,punch_in_time,punch_out_enabled,punch_out_time,updated_by,message_settings)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(site_id) DO UPDATE SET punch_in_enabled=$2,punch_in_time=$3,punch_out_enabled=$4,punch_out_time=$5,updated_by=$6,message_settings=$7,updated_at=NOW()`, [id,body.punch_in_enabled,body.punch_in_time,body.punch_out_enabled,body.punch_out_time,actor,JSON.stringify(messageSettings)]);
    await client.query("INSERT INTO site_attendance_reminder_logs(site_id,actor_user_id,action,details) VALUES($1,$2,'settings',$3)", [id,actor,JSON.stringify({ before: before || null, after: {...body,message_settings:messageSettings} })]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { client.release(); }
}
async function batchMessage(db, site, date, type, now) {
  const saved = (await db.query('SELECT message_settings FROM site_attendance_reminder_settings WHERE site_id=$1',[site])).rows[0];
  const config = normalizeMessageSettings(saved?.message_settings ?? {})[type];
  const existing = (await db.query(`SELECT message_id,title,message,mode FROM site_attendance_reminder_batches
    WHERE site_id=$1 AND reminder_date=$2 AND reminder_type=$3 AND message_config=$4::jsonb`,[site,date,type,JSON.stringify(config)])).rows[0];
  if (existing) return existing;
  const selected = chooseMessage(config);
  await db.query(`INSERT INTO site_attendance_reminder_batches(site_id,reminder_date,reminder_type,message_config,message_id,mode,title,message,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(site_id,reminder_date,reminder_type) DO UPDATE
    SET message_config=$4,message_id=$5,mode=$6,title=$7,message=$8,created_at=$9`,[site,date,type,JSON.stringify(config),selected.id,selected.mode,selected.title,selected.message,now]);
  return {message_id:selected.id,title:selected.title,message:selected.message,mode:selected.mode};
}
// Attendance-site geography is authoritative for an open punch; current posting is
// used for missing punch-in. No topics/broadcasts can leak reminders to other sites.
function candidatesSql() {
  return `WITH clock AS (SELECT $1::timestamptz AT TIME ZONE 'Asia/Kolkata' local_now), people AS (
    SELECT 'self_attendance'::text employee_kind,p.id::text employee_id,p.kothi_id site_id
    FROM self_attendance_employees p CROSS JOIN clock
    WHERE p.is_active=TRUE AND p.reminder_enabled IS DISTINCT FROM FALSE AND $3='punch-in'
      AND NOT self_attendance_is_week_off(p.id,clock.local_now::date)
      AND NOT EXISTS(SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=p.id AND l.requested_date=clock.local_now::date AND l.status='approved')
      AND NOT EXISTS(SELECT 1 FROM self_attendance_half_days h WHERE h.self_attendance_id=p.id AND h.requested_date=clock.local_now::date AND h.half='second' AND h.status='approved')
      AND NOT EXISTS(SELECT 1 FROM self_attendance_holidays h WHERE h.holiday_date=clock.local_now::date AND h.city_id=p.city_id AND (h.zone_id IS NULL OR h.zone_id=p.zone_id) AND (h.ward_id IS NULL OR h.ward_id=p.ward_id) AND (h.kothi_id IS NULL OR h.kothi_id=p.kothi_id))
      AND NOT EXISTS(SELECT 1 FROM self_attendance_records a WHERE a.self_attendance_id=p.id AND (a.date=clock.local_now::date OR (a.punch_in IS NOT NULL AND a.punch_out IS NULL)))
    UNION
    SELECT 'self_attendance',p.id::text,COALESCE(a.kothi_id,p.kothi_id)
    FROM self_attendance_records a JOIN self_attendance_employees p ON p.id=a.self_attendance_id CROSS JOIN clock
    WHERE $3='punch-out' AND p.is_active=TRUE AND p.reminder_enabled IS DISTINCT FROM FALSE
      AND a.date=clock.local_now::date AND a.punch_in IS NOT NULL AND a.punch_out IS NULL
    UNION
    SELECT 'regular',e.emp_id::text,COALESCE(a.ward_id,e.ward_id)
    FROM attendance a JOIN employee e ON e.emp_id=a.emp_id CROSS JOIN clock
    WHERE $3='punch-out' AND a.date=clock.local_now::date AND a.punch_in_time IS NOT NULL AND a.punch_out_time IS NULL
      AND COALESCE(to_jsonb(e)->>'is_deleted','false')<>'true'
      AND COALESCE(to_jsonb(e)->>'is_active','true')<>'false'
      AND NOT EXISTS(SELECT 1 FROM self_attendance_employees p WHERE p.emp_code=e.emp_code)
  ) SELECT DISTINCT employee_kind,employee_id FROM people WHERE site_id=$2
    AND ($4::text IS NULL OR (employee_kind=$4 AND employee_id=$5::text))`;
}
async function enqueue(db, id, type, now, manual = false) {
  const date = (await db.query("SELECT ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date::text date", [now])).rows[0].date;
  const rows = (await db.query(candidatesSql(), [now,id,type,null,null])).rows;
  if (!rows.length) return {eligible:0,queued:0,selected_message:null};
  const message = await batchMessage(db,id,date,type,now);
  let queued = 0;
  for (const p of rows) queued += (await db.query(`INSERT INTO site_attendance_reminder_deliveries(site_id,employee_kind,employee_id,reminder_date,reminder_type,title,message,created_at,manually_triggered,message_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT(site_id,employee_kind,employee_id,reminder_date,reminder_type) DO UPDATE
    SET status='queued',attempts=0,attempted_at=NULL,created_at=$8,manually_triggered=TRUE,title=EXCLUDED.title,message=EXCLUDED.message,message_id=EXCLUDED.message_id
    WHERE $9=TRUE AND site_attendance_reminder_deliveries.status IN ('failed','no-device','expired','cancelled')
    RETURNING id`, [id,p.employee_kind,p.employee_id,date,type,message.title,message.message,now,manual,message.message_id])).rows.length;
  return { eligible: rows.length, queued, selected_message:message };
}
async function deliver(db, now, onlySite = null, onlyType = null) {
  const totals = { sent: 0, failed: 0, noDestination: 0, skipped: 0 };
  await db.query(`UPDATE site_attendance_reminder_deliveries SET status='expired' WHERE status IN ('queued','retry') AND created_at<$1::timestamptz-INTERVAL '15 minutes'`,[now]);
  await db.query(`UPDATE site_attendance_reminder_deliveries d SET status='cancelled' WHERE status IN ('queued','retry') AND NOT manually_triggered
    AND NOT EXISTS(SELECT 1 FROM site_attendance_reminder_settings s WHERE s.site_id=d.site_id AND
      CASE d.reminder_type WHEN 'punch-in' THEN s.punch_in_enabled ELSE s.punch_out_enabled END)`);
  const rows = (await db.query(`SELECT *,reminder_date::text AS reminder_date FROM site_attendance_reminder_deliveries WHERE status IN ('queued','retry') AND attempts<3
    AND created_at>=$1::timestamptz-INTERVAL '15 minutes' AND reminder_date=($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
    AND (attempted_at IS NULL OR attempted_at<=$1::timestamptz-INTERVAL '1 minute')
    AND ($2::int IS NULL OR site_id=$2) AND ($3::text IS NULL OR reminder_type=$3) ORDER BY created_at,id LIMIT 500`, [now,onlySite,onlyType])).rows;
  const send = async row => {
    // Re-evaluate immediately before each send, including after a queued retry.
    const eligible = (await db.query(candidatesSql(), [now,row.site_id,row.reminder_type,row.employee_kind,row.employee_id])).rows.length > 0;
    if (!eligible) {
      await db.query("UPDATE site_attendance_reminder_deliveries SET status='skipped' WHERE id=$1", [row.id]);
      totals.skipped++; return;
    }
    // Persist the attempt before making an external request. A crash cannot send
    // this notification again; ordinary provider failures explicitly enable retry.
    await db.query("UPDATE site_attendance_reminder_deliveries SET status='sending',attempts=attempts+1,attempted_at=$2 WHERE id=$1", [row.id,now]);
    let result;
    try {
      result = await sendPushToSelfAttendances([{ id: row.id, self_attendance_id: row.employee_id, type: `${row.reminder_type}-reminder`, title: row.title, message: row.message, metadata: { reminder_date: row.reminder_date, site_id: row.site_id, category: 'attendance', kind: row.reminder_type } }], row.employee_kind==='regular');
    } catch (_) { result = { sent: 0, failed: 1 }; }
    for (const k of ['sent','failed','noDestination']) totals[k] += result[k] || 0;
    const status = result.sent > 0 ? 'sent' : result.noDestination > 0 ? 'no-device' : row.attempts >= 2 ? 'failed' : 'retry';
    await db.query('UPDATE site_attendance_reminder_deliveries SET status=$2,result=$3 WHERE id=$1', [row.id,status,JSON.stringify(result)]);
  };
  for (let offset=0;offset<rows.length;offset+=10) {
    // Keep the advisory lock until every in-flight send finishes, even if a
    // concurrent database operation fails.
    const results = await Promise.allSettled(rows.slice(offset,offset+10).map(send));
    const failure = results.find(result=>result.status==='rejected');
    if (failure) throw failure.reason;
  }
  return totals;
}
async function run({ site = null, type = null, actor = null, cities = null, now = new Date().toISOString() } = {}) {
  await ensureSchema();
  const client = await pool.connect();
  let locked = false;
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock(913428) locked')).rows[0]?.locked === true;
    if (!locked) { if (site) fail('Reminders are being sent. Retry shortly.', 409); return { busy: true }; }
    let due;
    if (site) {
      if (!['punch-in','punch-out'].includes(type)) fail('Select punch-in or punch-out.');
      await assertSite(client, site, cities);
      due = [{ site_id: site, reminder_type: type }];
    } else due = (await client.query(`SELECT s.site_id,r.reminder_type FROM site_attendance_reminder_settings s
      CROSS JOIN LATERAL (VALUES ('punch-in',s.punch_in_enabled,s.punch_in_time),('punch-out',s.punch_out_enabled,s.punch_out_time)) r(reminder_type,enabled,reminder_time)
      WHERE r.enabled AND ($1::timestamptz AT TIME ZONE 'Asia/Kolkata') >= ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date+r.reminder_time
        AND ($1::timestamptz AT TIME ZONE 'Asia/Kolkata') < ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date+r.reminder_time+INTERVAL '16 minutes'`, [now])).rows;
    let queued = 0, eligible = 0;
    const selectedMessages = [];
    for (const s of due) {
      const r = await enqueue(client,s.site_id,s.reminder_type,now,!!site); queued += r.queued; eligible += r.eligible;
      if (r.selected_message) selectedMessages.push({site_id:s.site_id,type:s.reminder_type,...r.selected_message});
    }
    const delivery = await deliver(client,now,site,type);
    const result = { eligible, queued, ...delivery, messages:selectedMessages };
    if (site) await client.query("INSERT INTO site_attendance_reminder_logs(site_id,actor_user_id,action,details) VALUES($1,$2,'send-now',$3)", [site,actor,JSON.stringify({ type,...result })]);
    return result;
  } finally {
    try { if (locked) await client.query('SELECT pg_advisory_unlock(913428)'); }
    finally { client.release(); }
  }
}
module.exports = { ensureSchema, validateSettings, siteId, locationSql, assertSite, saveSettings, candidatesSql, run, normalizeMessageSettings };
