'use strict';
const fs = require('fs');
const path = require('path');
const pool = require('../config/db');
const { sendEmail } = require('./emailService');
const { locationSql } = require('./siteAttendanceReminders');
const { withAttendanceIdentity } = require('./selfAttendanceRecordsIdentity');
const { attendanceReportVisibleSql } = require('./attendanceBlockReporting');
const { isOwner } = require('./attendanceEmailAccess');
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const keyPattern = /^(regular:[1-9]\d*|self:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
function clock(now = new Date()) {
  const value = new Date(now);
  if (!Number.isFinite(value.getTime())) fail('Invalid report time.');
  const local = value.toLocaleString('sv-SE', { timeZone:'Asia/Kolkata' });
  return { date:local.slice(0,10), time:local.slice(11,16), iso:value.toISOString() };
}
function validate(body = {}) {
  const name = String(body.name || 'MatrixTrack Update').trim();
  if (!name || name.length > 100 || /[\r\n]/.test(name)) fail('Report name must be 1–100 characters.');
  if (!Array.isArray(body.recipients) || !body.recipients.length || body.recipients.length > 30) fail('Add 1–30 recipient email addresses.');
  const recipients = [...new Set(body.recipients.map(e => String(e).trim().toLowerCase()))];
  if (recipients.some(e => e.length > 254 || !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(e))) fail('Enter valid recipient email addresses.');
  for (const field of ['send_time','late_cutoff']) if (!timePattern.test(body[field] || '')) fail('Enter valid HH:MM times (IST).');
  for (const field of ['enabled','include_late','include_punchout']) if (typeof body[field] !== 'boolean') fail('Choose report status and sections.');
  if (!body.include_late && !body.include_punchout) fail('Select at least one report section.');
  if (!Array.isArray(body.sites) || !body.sites.length || body.sites.length > 200) fail('Choose 1–200 sites.');
  const seen = new Set();
  const sites = body.sites.map(s => {
    const site_id = Number(s.site_id);
    if (!Number.isInteger(site_id) || site_id < 1 || site_id > 2147483647 || seen.has(site_id)) fail('Choose distinct valid sites.');
    seen.add(site_id);
    if (!['all','selected'].includes(s.mode)) fail('Choose whole site or selected employees.');
    if (!Array.isArray(s.employees) || s.employees.length > 10000) fail('Invalid employee selection.');
    const employees = [...new Set(s.employees.map(e => String(e).toLowerCase()))];
    if (employees.some(e => !keyPattern.test(e)) || (s.mode === 'selected' && !employees.length)) fail('Select employees for each selected-employees site.');
    return { site_id, mode:s.mode, employees:s.mode === 'all' ? [] : employees };
  });
  return { name, recipients, sites, send_time:body.send_time, late_cutoff:body.late_cutoff, enabled:body.enabled, include_late:body.include_late, include_punchout:body.include_punchout };
}
// Regular attendance stores IST wall-clock TIMESTAMP; Self Attendance uses TIMESTAMPTZ.
// Exclude mirrored regular identities; a person is counted once across selected sites.
const PEOPLE = `SELECT 'self:'||p.id::text employee_key,p.full_name name,p.emp_code,p.kothi_id site_id
  FROM self_attendance_employees p WHERE p.is_active=TRUE
  UNION ALL SELECT 'regular:'||e.emp_id::text,e.name,e.emp_code,e.ward_id FROM employee e
  WHERE COALESCE(to_jsonb(e)->>'is_deleted','false')<>'true'
    AND COALESCE(to_jsonb(e)->>'is_active','true')<>'false'
    AND NOT COALESCE(e.self_attendance_enabled,FALSE)
    AND NOT EXISTS(SELECT 1 FROM self_attendance_employees p WHERE p.emp_code=e.emp_code)`;
async function defaultOwnerScope(id, client) {
  const user = (await client.query('SELECT * FROM users WHERE user_id=$1',[id])).rows[0];
  if (!isOwner(user)) fail('The report owner no longer has permission. Save the report using an active Super Admin.',403);
  const scope = await require('../middleware/cityScope').buildCityScopeForUser(user);
  return scope.all ? null : scope.ids;
}
const peopleQuery = (client,sql,params) => client.query(withAttendanceIdentity(sql,params),params);
function createService({ db = pool, mail = sendEmail, configured = () => Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS), ownerScope = defaultOwnerScope } = {}) {
  let ready;
  async function ensureSchema() {
    if (!ready) ready = (async () => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_advisory_xact_lock(hashtext('attendance-email-schema'))");
        await client.query(fs.readFileSync(path.join(__dirname,'../db/migrations/20261213_attendance_email_reports.sql'),'utf8'));
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
    })().catch(e => { ready = null; throw e; });
    return ready;
  }
  async function allowedSites(client, sites, cities) {
    const ids = sites.map(s => s.site_id);
    const rows = (await client.query(`SELECT w.ward_id ${locationSql} WHERE w.ward_id=ANY($1::int[]) AND ($2::int[] IS NULL OR c.city_id=ANY($2))`,[ids,cities])).rows;
    if (rows.length !== ids.length) fail('A site is unavailable or outside your assigned cities.',403);
  }
  async function getReport(id, cities, client = db) {
    const report = (await client.query('SELECT * FROM attendance_email_reports WHERE id=$1',[id])).rows[0];
    if (!report) fail('Report not found.',404);
    await allowedSites(client,report.sites,cities);
    return report;
  }
  async function sites(cities) {
    return (await db.query(`SELECT w.ward_id site_id,w.ward_name site_name,c.city_name,z.zone_name ${locationSql}
      WHERE ($1::int[] IS NULL OR c.city_id=ANY($1)) ORDER BY c.city_name,w.ward_name,w.ward_id`,[cities])).rows;
  }
  async function employees(site, cities) {
    await allowedSites(db,[{site_id:site}],cities);
    return (await peopleQuery(db,`WITH people AS (${PEOPLE}) SELECT employee_key,name,emp_code FROM people WHERE site_id=$1 ORDER BY name,employee_key`,[site])).rows;
  }
  async function save(id, body, actor, cities) {
    const config = validate(body);
    if (id && !Number.isInteger(body.version)) fail('Refresh this report before saving.',409);
    await ensureSchema();
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      if (id) await getReport(id,cities,client);
      await allowedSites(client,config.sites,cities);
      const selected = config.sites.filter(s => s.mode === 'selected');
      if (selected.length) {
        const people = (await peopleQuery(client,`WITH people AS (${PEOPLE}) SELECT employee_key,site_id FROM people WHERE site_id=ANY($1::int[])`,[selected.map(s => s.site_id)])).rows;
        for (const s of selected) if (s.employees.some(k => !people.some(p => p.employee_key === k && p.site_id === s.site_id))) fail('An employee is inactive, moved, or unavailable at the selected site. Refresh the selection.');
      }
      const values = [config.name,JSON.stringify(config.recipients),JSON.stringify(config.sites),config.send_time,config.late_cutoff,config.include_late,config.include_punchout,config.enabled];
      const result = id
        ? await client.query(`UPDATE attendance_email_reports SET name=$1,recipients=$2,sites=$3,send_time=$4,late_cutoff=$5,include_late=$6,include_punchout=$7,enabled=$8,updated_at=NOW(),version=version+1,owner_id=$11 WHERE id=$9 AND version=$10 RETURNING *`,[...values,id,body.version,actor])
        : await client.query(`INSERT INTO attendance_email_reports(name,recipients,sites,send_time,late_cutoff,include_late,include_punchout,enabled,created_by,owner_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING *`,[...values,actor]);
      if (!result.rows.length) fail('This report changed. Refresh before saving.',409);
      const report = result.rows[0];
      await client.query('INSERT INTO attendance_email_audit(report_id,actor_id,action,details) VALUES($1,$2,$3,$4)',[report.id,actor,id ? 'updated':'created',JSON.stringify(config)]);
      await client.query('COMMIT');
      return report;
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    finally { client.release(); }
  }
  async function preview(report, now = new Date(), cities = null, client = db) {
    await allowedSites(client,report.sites,cities);
    const current = clock(now);
    const rows = (await peopleQuery(client,`WITH people AS (${PEOPLE}), punches AS (
      SELECT 'self:'||a.self_attendance_id::text employee_key,COALESCE(a.kothi_id,p.kothi_id) site_id,
        COALESCE(a.punch_in,(to_jsonb(a)->>'attempted_punch_in')::timestamptz) punch_in,a.punch_out,
        COALESCE(a.auto_punched_out,FALSE) OR LOWER(COALESCE(a.out_address,'')) LIKE '%auto punch%' auto_out
      FROM self_attendance_records a JOIN self_attendance_employees p ON p.id=a.self_attendance_id
      WHERE a.date=$1::date
        AND COALESCE(a.punch_in,(to_jsonb(a)->>'attempted_punch_in')::timestamptz) IS NOT NULL
        AND COALESCE(a.punch_in,(to_jsonb(a)->>'attempted_punch_in')::timestamptz) <= $2::timestamptz
        AND COALESCE(to_jsonb(a)->>'punch_approval_status','accepted') IN ('accepted','approved','pending_pm','pending_ho','pending_hod')
        AND ${attendanceReportVisibleSql('p.id','$1')}
      UNION ALL SELECT 'regular:'||a.emp_id::text,COALESCE(a.ward_id,e.ward_id),
        a.punch_in_time AT TIME ZONE 'Asia/Kolkata',a.punch_out_time AT TIME ZONE 'Asia/Kolkata',
        COALESCE(a.auto_punched_out,FALSE) OR LOWER(COALESCE(a.out_address,'')) LIKE '%auto punch%'
      FROM attendance a JOIN employee e ON e.emp_id=a.emp_id
      WHERE a.date::date=$1::date AND a.punch_in_time IS NOT NULL AND a.punch_in_time <= ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')
    ), selected AS (SELECT * FROM jsonb_to_recordset($3::jsonb) AS s(site_id INT,mode TEXT,employees JSONB))
    SELECT p.employee_key,p.name,p.emp_code,string_agg(DISTINCT w.ward_name,', ' ORDER BY w.ward_name) site_name,
      MIN(a.punch_in) punch_in,MAX(a.punch_out) punch_out,
      MIN(a.punch_in) > (($1::date + $4::time) AT TIME ZONE 'Asia/Kolkata') late,
      to_char(MIN(a.punch_in) AT TIME ZONE 'Asia/Kolkata','HH24:MI:SS') punch_in_time,
      to_char(MAX(a.punch_out) AT TIME ZONE 'Asia/Kolkata','HH24:MI:SS') punch_out_time,
      COALESCE(BOOL_OR(a.punch_in IS NOT NULL AND (a.punch_out IS NULL OR a.punch_out>$2::timestamptz)),FALSE) pending,
      COALESCE(BOOL_OR(a.auto_out AND a.punch_out<=$2::timestamptz),FALSE) auto_out
    FROM people p LEFT JOIN punches a ON a.employee_key=p.employee_key
    JOIN selected s ON s.site_id=COALESCE(a.site_id,p.site_id) AND (s.mode='all' OR s.employees ? p.employee_key)
    JOIN wards w ON w.ward_id=s.site_id GROUP BY p.employee_key,p.name,p.emp_code ORDER BY p.name,p.employee_key`,[current.date,current.iso,JSON.stringify(report.sites),report.late_cutoff])).rows;
    const details = rows.map(p => ({...p,late:Boolean(p.late)}));
    return { name:report.name, sites:report.sites, date:current.date, as_of:current.iso, cutoff:report.late_cutoff, include_late:report.include_late, include_punchout:report.include_punchout,
      covered:details.length, present:details.filter(p => p.punch_in).length,
      late:report.include_late ? details.filter(p => p.late).length : null,
      pending:report.include_punchout ? details.filter(p => p.pending).length : null,
      auto_closed:report.include_punchout ? details.filter(p => p.auto_out).length : null,
      employees:details.filter(p => (report.include_late && p.late) || (report.include_punchout && (p.pending || p.auto_out))) };
  }
  async function list(cities) {
    const rows = (await db.query('SELECT * FROM attendance_email_reports ORDER BY id DESC')).rows;
    const allowed = new Set((await sites(cities)).map(s => s.site_id));
    return rows.filter(r => r.sites.every(s => allowed.has(s.site_id)));
  }
  async function history(id,cities) {
    await getReport(id,cities);
    const rows = (await db.query(`SELECT b.id,b.report_date::text,b.created_at,b.snapshot,d.recipient,d.status,d.attempted_at,d.accepted_at,d.error
      FROM attendance_email_batches b JOIN attendance_email_deliveries d ON d.batch_id=b.id WHERE b.report_id=$1 ORDER BY b.report_date DESC,d.id DESC LIMIT 300`,[id])).rows;
    const allowed = new Set((await sites(cities)).map(s => s.site_id));
    return rows.filter(r => r.snapshot.sites.every(s => allowed.has(s.site_id)));
  }
  async function dispatch(id,{now = new Date(),cities = null,actor = null,manual = false} = {}) {
    if (!configured()) fail('Configure backend EMAIL_USER and EMAIL_PASS before sending.',503);
    await ensureSchema();
    const client = await db.connect();
    let locked = false;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtext('attendance-email-dispatch')) locked")).rows[0].locked;
      if (!locked) { if (manual) fail('Email dispatch is busy. Try again shortly.',409); return {busy:true}; }
      let report = await getReport(id,cities,client);
      if (!manual) {
        cities = await ownerScope(report.owner_id,client);
        report = await getReport(id,cities,client);
      }
      if (!manual && !report.enabled) return {skipped:true};
      const current = clock(now);
      await client.query(`UPDATE attendance_email_deliveries SET status='unknown',error='Delivery interrupted; check provider logs before any resend.' WHERE status='sending' AND attempted_at<$1::timestamptz-INTERVAL '15 minutes'`,[current.iso]);
      let batch = (await client.query('SELECT * FROM attendance_email_batches WHERE report_id=$1 AND report_date=$2::date',[id,current.date])).rows[0];
      if (!batch) {
        const snapshot = await preview(report,now,cities,client);
        await client.query('BEGIN');
        try {
          batch = (await client.query('INSERT INTO attendance_email_batches(report_id,report_date,snapshot) VALUES($1,$2,$3) RETURNING *',[id,current.date,JSON.stringify(snapshot)])).rows[0];
          for (const recipient of report.recipients) await client.query('INSERT INTO attendance_email_deliveries(batch_id,recipient) VALUES($1,$2)',[batch.id,recipient]);
          await client.query('COMMIT');
        } catch (e) { await client.query('ROLLBACK'); throw e; }
      }
      await allowedSites(client,batch.snapshot.sites,cities);
      if (actor) await client.query("INSERT INTO attendance_email_audit(report_id,actor_id,action,details) VALUES($1,$2,'send-now',$3)",[id,actor,JSON.stringify({batch_id:batch.id})]);
      const deliveries = (await client.query("SELECT * FROM attendance_email_deliveries WHERE batch_id=$1 AND status='queued' ORDER BY id",[batch.id])).rows;
      let accepted = 0, failed = 0, unknown = 0;
      // The first send freezes today's snapshot and recipients. Later edits apply tomorrow.
      const rendered = render(batch.snapshot);
      for (const delivery of deliveries) {
        // Pause or recipient removal during a long dispatch must stop remaining sends.
        const latest = await getReport(id,cities,client);
        if (!manual && !latest.enabled) break;
        if (!latest.recipients.includes(delivery.recipient)) {
          await client.query("UPDATE attendance_email_deliveries SET status='failed',error='Recipient removed before dispatch.' WHERE id=$1",[delivery.id]);
          continue;
        }
        await client.query("UPDATE attendance_email_deliveries SET status='sending',attempted_at=$2,error=NULL WHERE id=$1",[delivery.id,new Date().toISOString()]);
        let result;
        try { result = await mail(delivery.recipient,rendered.subject,rendered.text,rendered.html); }
        catch (error) { result = {success:false,error}; }
        const acceptedByProvider = result.success && (!Array.isArray(result.info?.accepted) || result.info.accepted.some(e => String(e).toLowerCase() === delivery.recipient));
        const definitiveFailure = Number(result.error?.responseCode) >= 400 || (result.success && !acceptedByProvider);
        const status = acceptedByProvider ? 'accepted' : definitiveFailure ? 'failed' : 'unknown';
        const error = acceptedByProvider ? null : status === 'unknown' ? 'Provider acceptance is uncertain. Check mail provider logs; automatic resend is blocked.' : 'Mail provider rejected this recipient.';
        await client.query(`UPDATE attendance_email_deliveries SET status=$2,accepted_at=CASE WHEN $2='accepted' THEN $3::timestamptz ELSE NULL END,error=$4,message_id=$5 WHERE id=$1`,[delivery.id,status,new Date().toISOString(),error,result.info?.messageId || null]);
        if (status === 'accepted') accepted++; else if (status === 'failed') failed++; else unknown++;
      }
      return {accepted,failed,unknown,skipped:deliveries.length === 0,batch_id:batch.id};
    } finally {
      try { if (locked) await client.query("SELECT pg_advisory_unlock(hashtext('attendance-email-dispatch'))"); }
      finally { client.release(); }
    }
  }
  async function run(now = new Date()) {
    await ensureSchema();
    if (!configured()) return {configured:false};
    const current = clock(now), minute = value => Number(value.slice(0,2))*60+Number(value.slice(3,5));
    const reports = (await db.query('SELECT id,send_time FROM attendance_email_reports WHERE enabled=TRUE ORDER BY id')).rows;
    for (const report of reports) {
      const elapsed = minute(current.time)-minute(report.send_time);
      if (elapsed >= 0 && elapsed <= 60) {
        try { await dispatch(report.id,{now}); }
        catch (e) { console.error('[Attendance email]',report.id,e.message); }
      }
    }
    return {configured:true};
  }
  return {ensureSchema,sites,employees,save,getReport,preview,list,history,dispatch,run,configured};
}
function render(s) {
  const title = 'MatrixTrack Update';
  const asOf = new Date(s.as_of).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'});
  const cutoffHour = Number(s.cutoff.slice(0,2));
  const cutoffTime = `${cutoffHour % 12 || 12}:${s.cutoff.slice(3)} ${cutoffHour < 12 ? 'AM' : 'PM'}`;
  const reportTime = new Date(s.as_of).toLocaleTimeString('en-US',{timeZone:'Asia/Kolkata',hour:'numeric',minute:'2-digit'});
  const summary = [`Covered employees: ${s.covered}`,`Employees with punch-in: ${s.present}`];
  if (s.include_late) summary.push(`Arrived after ${cutoffTime} (IST): ${s.late}${s.late === 0 ? ' — Nobody is late.' : ''}`);
  if (s.include_punchout) summary.push(`Punch-out pending as of ${reportTime} (IST): ${s.pending}`,`Manual punch-out missed (system auto-closed): ${s.auto_closed}`);
  const status = p => [s.include_late && p.late ? 'Late arrival':null,s.include_punchout && p.pending ? 'Punch-out pending':null,s.include_punchout && p.auto_out ? 'Manual punch-out missed (auto-closed)':null].filter(Boolean).join('; ');
  const note = 'Status as of the time shown (IST). Open punches may be ongoing duties, including night shifts. No punch-in is not counted as missing punch-out. Section counts may overlap.';
  const text = [title,s.name,s.date,`As of ${asOf} IST`,...summary,'',...s.employees.map(p => `${p.name} | ${p.emp_code || ''} | ${p.site_name} | In: ${p.punch_in_time || '—'} | Out: ${p.pending ? 'Pending' : p.punch_out_time || '—'} | ${status(p)}`),s.employees.length ? '' : 'No matching attendance exceptions.',note].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;color:#18233b;max-width:900px;margin:auto"><h1>${title}</h1><h2>${escapeHtml(s.name)}</h2><p>${escapeHtml(s.date)} · As of ${escapeHtml(asOf)} IST</p>${summary.map(v=>`<p>${escapeHtml(v)}</p>`).join('')}<table cellpadding="9" cellspacing="0" style="border-collapse:collapse;width:100%;border:1px solid #ddd"><thead style="background:#eef2ff"><tr>${['Employee','Code','Site','Punch-in (IST)','Punch-out (IST)','Status'].map(v=>`<th align="left">${v}</th>`).join('')}</tr></thead><tbody>${s.employees.map(p=>`<tr>${[p.name,p.emp_code,p.site_name,p.punch_in_time || '—',p.pending ? 'Pending':p.punch_out_time || '—',status(p)].map(v=>`<td style="border-top:1px solid #ddd">${escapeHtml(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>${s.employees.length ? '' : '<p>No matching attendance exceptions.</p>'}<p style="color:#64748b;font-size:12px">${note}</p></div>`;
  return {subject:`${title} — ${s.name === title ? s.date : `${s.name} — ${s.date}`}`,text,html};
}
module.exports = {...createService(),createService,validate,clock,render,PEOPLE};
