const fs = require('fs');
const path = require('path');
const pool = require('../config/db');
const { todayIST } = require('./selfAttendanceWeeklyOff');
const { ensureSelfAttendanceLeaveSchema } = require('./selfAttendanceLeaveSchema');
const push = require('./selfAttendancePushService');
let ready;
async function ensureSchema() {
  if (!ready) ready = (async () => {
    await ensureSelfAttendanceLeaveSchema();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('punchout-accountability-schema'))");
      await client.query(fs.readFileSync(path.join(__dirname, '../db/migrations/20261201_punchout_followups.sql'), 'utf8'));
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  })().catch(e => { ready = null; throw e; });
  return ready;
}
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const uuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
function dateRange(input = {}) {
  const yesterday = new Date(`${todayIST()}T00:00:00Z`); yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const end = String(input.end_date || yesterday.toISOString().slice(0,10));
  const start = String(input.start_date || end);
  const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
  if (!valid(start) || !valid(end) || start > end || end >= todayIST() || (Date.parse(end)-Date.parse(start))/86400000 > 365) fail('Choose up to 366 days ending no later than yesterday.');
  return { start, end };
}
function filters(input = {}) {
  const result = { ...dateRange(input), search: String(input.search || '').trim(), status: input.status || 'all' };
  if (result.search.length > 100) fail('Search must be at most 100 characters.');
  for (const name of ['site_id','city_id','zone_id']) {
    const value = String(input[name] || '');
    if (value && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 2147483647)) fail('Invalid location filter.');
    result[name] = value ? Number(value) : null;
  }
  if (input.head_id && !uuid(input.head_id)) fail('Invalid Project Head.');
  result.head_id = input.head_id || null;
  if (!['all','no_action','notified','pending','submitted','reviewed'].includes(result.status)) fail('Invalid follow-up status.');
  return result;
}
// Attendance dates and attendance-site geography are used, rather than the employee's current city.
const RECORDS = `WITH records AS (
 SELECT 'regular'::text employee_kind,e.emp_id::text employee_id,e.name full_name,e.emp_code,
  COALESCE(a.ward_id,e.ward_id) site_id,a.date::date date,a.punch_in_time punch_in,a.punch_out_time punch_out,
  (COALESCE(a.auto_punched_out,FALSE) OR LOWER(COALESCE(a.out_address,'')) LIKE '%auto punch%') auto_punched_out
 FROM attendance a JOIN employee e ON e.emp_id=a.emp_id
 WHERE a.punch_in_time IS NOT NULL AND NOT COALESCE(e.self_attendance_enabled,FALSE)
  AND NOT EXISTS(SELECT 1 FROM self_attendance_employees p WHERE p.emp_code=e.emp_code)
 UNION ALL
 SELECT 'self_attendance',p.id::text,p.full_name,p.emp_code,COALESCE(a.kothi_id,p.kothi_id),a.date::date,a.punch_in,a.punch_out,
  (COALESCE(a.auto_punched_out,FALSE) OR LOWER(COALESCE(a.out_address,'')) LIKE '%auto punch%')
 FROM self_attendance_records a JOIN self_attendance_employees p ON p.id=a.self_attendance_id
 WHERE a.punch_in IS NOT NULL AND NOT self_attendance_is_week_off(p.id,a.date::date)
  AND NOT EXISTS(SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=p.id AND l.requested_date=a.date::date AND l.status='approved')
), located AS (
 SELECT r.*,w.ward_name site_name,z.zone_id,z.zone_name,c.city_id,c.city_name,
  (r.punch_out IS NULL OR r.auto_punched_out) missed
 FROM records r JOIN wards w ON w.ward_id=r.site_id
 LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id))
 LEFT JOIN cities c ON c.city_id=z.city_id
)`;
const HEADS = `SELECT DISTINCT p.id,p.full_name,s.kothi_id site_id FROM self_attendance_site_access s
 JOIN self_attendance_employees p ON p.id=s.self_attendance_id AND p.is_active=TRUE
 JOIN self_attendance_designation_assignments da ON da.self_attendance_id=p.id
 JOIN designation d ON d.designation_id=da.designation_id
 WHERE d.designation_name IN ('Project Manager','Project Head / Site Head','HO Coordinator','Head of Department')`;
const state = history => {
  const request = history.find(h => h.action === 'ask_reason');
  return request ? request.reviewed_at ? 'reviewed' : request.submitted_at ? 'submitted' : 'pending' : history.length ? 'notified' : 'no_action';
};
function streakOf(rows) {
  const dates = [];
  for (const row of rows) { if (!row.missed) break; dates.push(String(row.date).slice(0,10)); }
  return dates;
}
async function eligibility(db, kind, employeeId, siteId, end, onlyUnrequested = false) {
  // A normal manual punch-out breaks the run. Days with no attendance do not.
  const result = await db.query(`${RECORDS} SELECT date::text,bool_and(missed) missed FROM located r
    WHERE employee_kind=$1 AND employee_id=$2 AND site_id=$3 AND date <= $4::date
      AND date >= $4::date - INTERVAL '365 days'
      AND (employee_kind<>'self_attendance' OR (NOT self_attendance_is_week_off((CASE WHEN employee_kind='self_attendance' THEN employee_id::uuid END),date)
        AND NOT EXISTS(SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=(CASE WHEN r.employee_kind='self_attendance' THEN r.employee_id::uuid END) AND l.requested_date=r.date AND l.status='approved')))
    GROUP BY date ORDER BY date DESC`, [kind,employeeId,siteId,end]);
  const streak=streakOf(result.rows);
  if(!onlyUnrequested||!streak.length)return streak;
  const requested=await db.query(`SELECT DISTINCT unnest(dates)::text date FROM punchout_followups
    WHERE employee_kind=$1 AND employee_id=$2 AND site_id=$3 AND action='ask_reason'`,[kind,employeeId,siteId]);
  const covered=new Set(requested.rows.map(r=>r.date));
  // Once answered, a fresh group of three missed days can be followed up again.
  return streak.filter(date=>!covered.has(date));
}
async function report(db, scope, f) {
  const params = [f.start,f.end,scope.actor || null,scope.cities ?? null,f.city_id,f.zone_id,f.site_id,f.search,f.head_id];
  const rows = (await db.query(`${RECORDS}, filtered AS (SELECT DISTINCT ON (employee_kind,employee_id,site_id,date) r.* FROM located r WHERE missed AND date BETWEEN $1::date AND $2::date
   AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$3 AND s.kothi_id=r.site_id))
   AND ($4::int[] IS NULL OR city_id=ANY($4)) AND ($5::int IS NULL OR city_id=$5)
   AND ($6::int IS NULL OR zone_id=$6) AND ($7::int IS NULL OR site_id=$7)
   AND ($8::text='' OR full_name ILIKE '%'||$8||'%' OR emp_code ILIKE '%'||$8||'%')
   AND ($9::uuid IS NULL OR EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$9 AND s.kothi_id=r.site_id))
   ORDER BY employee_kind,employee_id,site_id,r.date DESC,auto_punched_out DESC)
   SELECT employee_kind,employee_id,full_name,emp_code,site_id,site_name,zone_id,zone_name,city_id,city_name,
     COUNT(*)::int missed_days,COUNT(*) FILTER(WHERE auto_punched_out)::int auto_punched_days,
     COUNT(*) FILTER(WHERE NOT auto_punched_out)::int still_open_days,
     JSON_AGG(JSON_BUILD_OBJECT('date',date::text,'punch_in',punch_in,'punch_out',punch_out,
       'status',CASE WHEN auto_punched_out THEN 'auto_punched_out' ELSE 'punch_out_pending' END) ORDER BY date DESC) dates
   FROM filtered GROUP BY employee_kind,employee_id,full_name,emp_code,site_id,site_name,zone_id,zone_name,city_id,city_name
   ORDER BY full_name,employee_kind,employee_id,site_id`, params)).rows;
  const history = (await db.query(`SELECT h.*,to_json(h.dates) AS dates FROM punchout_followups h WHERE dates && ARRAY(SELECT generate_series($1::date,$2::date,'1 day')::date)
    AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$3 AND s.kothi_id=h.site_id))
    AND ($4::int[] IS NULL OR city_id=ANY($4)) AND ($5::int IS NULL OR city_id=$5) AND ($6::int IS NULL OR zone_id=$6)
    AND ($7::int IS NULL OR site_id=$7) AND ($8::text='' OR employee_name ILIKE '%'||$8||'%' OR emp_code ILIKE '%'||$8||'%')
    AND ($9::uuid IS NULL OR actor_id=$9) ORDER BY created_at DESC,id DESC`, params)).rows;
  for(const h of history)h.can_review=!!scope.actor&&h.actor_id===scope.actor;
  const heads = (await db.query(`SELECT h.* FROM (${HEADS}) h JOIN wards w ON w.ward_id=h.site_id
    LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id))
    WHERE ($1::int[] IS NULL OR z.city_id=ANY($1)) AND ($2::uuid IS NULL OR h.id=$2)
      AND ($3::int IS NULL OR z.city_id=$3) AND ($4::int IS NULL OR z.zone_id=$4) AND ($5::int IS NULL OR h.site_id=$5)
      AND ($6::uuid IS NULL OR EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$6 AND s.kothi_id=h.site_id))`,
  [scope.cities ?? null,f.head_id,f.city_id,f.zone_id,f.site_id,scope.actor||null])).rows;
  const caseKey=row=>`${row.employee_kind}:${row.employee_id}:${row.site_id}`;
  const histories=new Map(),siteHeads=new Map();
  for(const h of history){const key=caseKey(h);if(!histories.has(key))histories.set(key,[]);histories.get(key).push(h);}
  for(const h of heads){if(!siteHeads.has(h.site_id))siteHeads.set(h.site_id,[]);siteHeads.get(h.site_id).push(h);}
  let data=rows.map(row=>({...row,heads:siteHeads.get(row.site_id)||[],history:histories.get(caseKey(row))||[]}));
  for (const row of data) {
    row.status=state(row.history);
    row.notify_count=row.history.filter(h=>h.action==='notify').length;
    row.reason_count=row.history.filter(h=>h.action==='ask_reason').length;
  }
  if (f.status!=='all') data=data.filter(r=>r.status===f.status);
  const summary={people:new Set(data.map(r=>`${r.employee_kind}:${r.employee_id}`)).size,sites:new Set(data.map(r=>r.site_id)).size,
    missed_days:data.reduce((s,r)=>s+r.missed_days,0),auto_punched_days:data.reduce((s,r)=>s+r.auto_punched_days,0),
    still_open_days:data.reduce((s,r)=>s+r.still_open_days,0),notified:history.filter(h=>h.action==='notify').length,
    requested:history.filter(h=>h.action==='ask_reason').length,pending:history.filter(h=>h.action==='ask_reason'&&!h.submitted_at).length,
    submitted:history.filter(h=>h.submitted_at).length,no_action:data.filter(r=>r.status==='no_action').length};
  const headSummary=[...new Set(heads.map(h=>h.id))].map(id=>{
    const assigned=heads.filter(h=>h.id===id),affected=data.filter(r=>assigned.some(h=>h.site_id===r.site_id)),actions=history.filter(h=>h.actor_id===id);
    return {id,name:assigned[0].full_name,assigned_sites:assigned.length,affected_sites:new Set(affected.map(r=>r.site_id)).size,
      people:new Set(affected.map(r=>`${r.employee_kind}:${r.employee_id}`)).size,missed_days:affected.reduce((s,r)=>s+r.missed_days,0),
      notified:actions.filter(h=>h.action==='notify').length,requested:actions.filter(h=>h.action==='ask_reason').length,
      pending:actions.filter(h=>h.action==='ask_reason'&&!h.submitted_at).length,submitted:actions.filter(h=>h.submitted_at).length,
      no_action:affected.filter(r=>!r.history.some(h=>h.actor_id===id)).length};
  });
  return {data,history,summary,heads:headSummary};
}
async function sendNotification(db, employeeKind, employeeId, title, message, metadata) {
  if (employeeKind==='self_attendance') {
    const result=await db.query(`INSERT INTO self_attendance_notifications(self_attendance_id,type,title,message,metadata)
      VALUES($1,'punchout-followup',$2,$3,$4) RETURNING *`,[employeeId,title,message,metadata]);
    return result.rows[0];
  }
  // Regular employees receive the persisted follow-up through /self/punchout-followups too.
  return {self_attendance_id:employeeId,title,message,metadata,type:'punchout-followup'};
}
async function deliver(notice, kind) {
  try { return {status:'attempted',...await push.sendPushToSelfAttendances([notice],kind==='regular')}; }
  catch(e) { console.warn('[Punchout push]',e.message); return {status:'failed'}; }
}
async function createAction(actorId, body) {
  const f=filters(body);
  if (!['notify','ask_reason'].includes(body.action) || !f.site_id || !['regular','self_attendance'].includes(body.employee_kind) ||
    (body.employee_kind==='self_attendance'?!uuid(body.employee_id):!/^\d+$/.test(String(body.employee_id)))) fail('Invalid follow-up action.');
  await ensureSchema();
  const client=await pool.connect(); let entry,notice;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`${body.employee_kind}:${body.employee_id}:${f.site_id}`]);
    const actor=(await client.query('SELECT full_name FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE',[actorId])).rows[0];
    if(!actor)fail('Active Project Head required.',403);
    const allowed=(await client.query('SELECT 1 FROM self_attendance_site_access WHERE self_attendance_id=$1 AND kothi_id=$2',[actorId,f.site_id])).rows.length;
    if(!allowed)fail('Site is outside your assigned access.',403);
    const found=await report(client,{actor:actorId},{...f,status:'all',search:''});
    const employee=found.data.find(r=>r.employee_kind===body.employee_kind&&r.employee_id===String(body.employee_id));
    if(!employee)fail('No missed punch-outs for this employee and date range.',409);
    let dates=employee.dates.map(d=>d.date);
    if(body.action==='ask_reason') {
      dates=await eligibility(client,body.employee_kind,String(body.employee_id),f.site_id,dates[0],true);
      if(dates.length<3)fail('A reason can be requested after more than two consecutive attended days with missed manual punch-out.',409);
      if((await client.query(`SELECT 1 FROM punchout_followups WHERE employee_kind=$1 AND employee_id=$2 AND site_id=$3 AND action='ask_reason'
        AND (submitted_at IS NULL OR dates && $4::date[])`,[body.employee_kind,String(body.employee_id),f.site_id,dates])).rows.length) fail('A reason has already been requested for these days. See follow-up history.',409);
    } else if((await client.query(`SELECT 1 FROM punchout_followups WHERE actor_id=$1 AND employee_kind=$2 AND employee_id=$3 AND site_id=$4
      AND action='notify' AND created_at>NOW()-INTERVAL '1 day' AND dates && $5::date[]`,[actorId,body.employee_kind,String(body.employee_id),f.site_id,dates])).rows.length) fail('This employee was already notified for these days in the last 24 hours.',409);
    entry=(await client.query(`INSERT INTO punchout_followups(actor_id,actor_name,employee_kind,employee_id,employee_name,emp_code,
      site_id,site_name,zone_id,zone_name,city_id,city_name,action,dates) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *,to_json(dates) AS dates`,
    [actorId,actor.full_name,body.employee_kind,String(body.employee_id),employee.full_name,employee.emp_code,employee.site_id,employee.site_name,
      employee.zone_id,employee.zone_name,employee.city_id,employee.city_name,body.action,dates])).rows[0];
    notice=await sendNotification(client,body.employee_kind,String(body.employee_id),body.action==='ask_reason'?'Reason required: missed punch-out':'Reminder: manual punch-out missed',
      `${actor.full_name} ${body.action==='ask_reason'?'has requested your reason':'has sent a reminder'} for missed punch-out at ${employee.site_name}. Open MatrixTrack to respond.`,
      {kind:'punchout-followup',followup_id:entry.id,action:body.action});
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  const pushResult=await deliver(notice,body.employee_kind);
  await pool.query('UPDATE punchout_followups SET push_result=$2 WHERE id=$1',[entry.id,pushResult]);
  return {...entry,push_result:pushResult};
}
async function pending(kind,id) {
  await ensureSchema();
  return (await pool.query(`SELECT *,to_json(dates) AS dates FROM punchout_followups WHERE employee_kind=$1 AND employee_id=$2 AND
    ((action='ask_reason' AND submitted_at IS NULL) OR (action='notify' AND read_at IS NULL))
    ORDER BY CASE WHEN action='ask_reason' THEN 0 ELSE 1 END,created_at,id`,[kind,String(id)])).rows;
}
async function respond(kind,id,requestId,body) {
  if(!uuid(requestId))fail('Invalid follow-up.');
  await ensureSchema();
  const reason=typeof body.reason==='string'?body.reason.trim():'';
  const client=await pool.connect();let entry,notice;
  try {
    await client.query('BEGIN');
    entry=(await client.query('SELECT *,to_json(dates) AS dates FROM punchout_followups WHERE id=$1 AND employee_kind=$2 AND employee_id=$3 FOR UPDATE',[requestId,kind,String(id)])).rows[0];
    if(!entry)fail('Follow-up not found.',404);
    if(entry.action==='ask_reason') {
      if(reason.length<3||reason.length>2000)fail('Enter a reason between 3 and 2000 characters.');
      if(!entry.submitted_at) {
        entry=(await client.query('UPDATE punchout_followups SET reason=$2,submitted_at=NOW(),read_at=NOW() WHERE id=$1 RETURNING *,to_json(dates) AS dates',[requestId,reason])).rows[0];
        notice=await sendNotification(client,'self_attendance',entry.actor_id,'Punch-out reason submitted',`${entry.employee_name} submitted a reason for ${entry.site_name}. Open Punch-out Follow-up to review.`,{kind:'missed-punch-out-report',followup_id:entry.id,reminder_date:String(entry.dates[0]).slice(0,10)});
      }
    }else await client.query('UPDATE punchout_followups SET read_at=COALESCE(read_at,NOW()) WHERE id=$1',[requestId]);
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  if(notice)await pool.query('UPDATE punchout_followups SET response_push_result=$2 WHERE id=$1',[entry.id,await deliver(notice,'self_attendance')]);
  return entry;
}
async function review(actorId,id) {
  if(!uuid(id))fail('Invalid follow-up.');
  await ensureSchema();
  const result=await pool.query(`UPDATE punchout_followups h SET reviewed_at=COALESCE(reviewed_at,NOW()) WHERE id=$1 AND actor_id=$2
    AND submitted_at IS NOT NULL AND EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=$2 AND s.kothi_id=h.site_id) RETURNING *,to_json(dates) AS dates`,[id,actorId]);
  if(!result.rows.length)fail('Submitted reason not found within your follow-up access.',404);
  return result.rows[0];
}
module.exports={ensureSchema,filters,dateRange,report,eligibility,createAction,pending,respond,review,uuid,streakOf};
