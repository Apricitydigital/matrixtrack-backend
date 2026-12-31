const pool = require('../config/db');
const { ensureSelfAttendanceLeaveSchema } = require('../utils/selfAttendanceLeaveSchema');
const { capabilities } = require('../utils/selfAttendancePunchCutoff');
const { todayIST } = require('../utils/selfAttendanceWeeklyOff');
const { balances, requireQuota, audit, notify } = require('../utils/selfAttendanceLeaveWorkflow');
const hierarchy = require('../utils/leaveHierarchy');
const {sendPushToSelfAttendances}=require('../utils/selfAttendancePushService');
const {randomUUID}=require('crypto');
const push=async notices=>{for(const regular of [false,true]){const rows=notices.filter(n=>!!n.regular===regular);if(rows.length)try{await sendPushToSelfAttendances(rows,regular);}catch(e){console.warn('[Leave push]',e.message);}}};
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const endpoint = handler => async (req, res) => {
  try { await ensureSelfAttendanceLeaveSchema(); if(req.leaveActor){try{await hierarchy.person(pool,req.leaveActor);}catch(e){if(!e.status)throw e;fail('An active employee app account is required.',403);}} await handler(req, res); }
  catch (error) {
    if (!error.status) console.error('[LeaveWorkflow]', error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to process leave request.' });
  }
};
async function transaction(handler) {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const result = await handler(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
const requestLeave = endpoint(async (req,res)=>{
 const employee=req.self_attendance.self_attendance_id,body=req.body||{};
 const dates=body.dates===undefined?[String(body.date||body.requested_date||'')]:body.dates;
 const type=String(body.leave_type||body.leaveType||'').trim().toUpperCase(),reason=String(body.reason||'').trim();
 if(!Array.isArray(dates)||!dates.length||dates.length>366||dates.some(d=>typeof d!=='string'||!validDate(d)||d<todayIST())||new Set(dates).size!==dates.length)fail('Choose up to 366 unique dates, today or later.');
 if(!['MEDICAL','CASUAL','PAID','UNPAID'].includes(type)||reason.length>2000)fail('Choose a valid leave type and a reason under 2000 characters.');
 const notices=[],batch=randomUUID();
 const result=await transaction(async client=>{
  if(!(await client.query('SELECT id FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE FOR UPDATE',[employee])).rows.length)fail('Employee is inactive or unavailable.',403);
  const chain=await hierarchy.resolve(client,employee);
  if(!hierarchy.ready(chain))fail('Your approval hierarchy is incomplete. Ask your administrator to map active, distinct approvers.',409);
  const items=[];
  for(const date of [...dates].sort())try{
   const before=(await client.query('SELECT *,requested_date::text AS requested_date FROM self_attendance_leave_requests WHERE self_attendance_id=$1 AND requested_date=$2 FOR UPDATE',[employee,date])).rows[0];
   if(before?.status==='approved'||before?.status==='pending')fail('A leave request is already approved or awaiting approval for this date.',409);
   if((await client.query("SELECT 1 FROM self_attendance_half_days WHERE self_attendance_id=$1 AND requested_date=$2 AND status IN ('pending','approved')",[employee,date])).rows.length)fail('You already have a half day request for this date.',409);
   if((await client.query('SELECT 1 FROM self_attendance_records WHERE self_attendance_id=$1 AND date=$2 AND (punch_in IS NOT NULL OR attempted_punch_in IS NOT NULL)',[employee,date])).rows.length)fail('Attendance already exists for this date.',409);
   if((await client.query('SELECT self_attendance_is_week_off($1,$2::date) AS off',[employee,date])).rows[0].off)fail('This date is already your assigned Week Off.');
   await requireQuota(client,employee,type,date,before?.id);
   const stage=chain.route==='hod'?'pending_hod':'pending_pm',values=[employee,date,type,reason||null,stage,chain.route,JSON.stringify(chain),batch];
   const after=before?(await client.query(`UPDATE self_attendance_leave_requests SET leave_type=$3,reason=$4,status='pending',approval_stage=$5,approval_route=$6,approval_chain=$7::jsonb,batch_id=$8,
    requested_at=NOW(),reviewed_by=NULL,reviewed_at=NULL,review_note=NULL,auto_rejected_at=NULL,
    pm_reviewer_id=NULL,pm_reviewed_at=NULL,pm_note=NULL,ho_reviewer_id=NULL,ho_reviewed_at=NULL,ho_note=NULL,hod_reviewer_id=NULL,hod_reviewed_at=NULL,hod_note=NULL
    WHERE self_attendance_id=$1 AND requested_date=$2 RETURNING *,requested_date::text AS requested_date`,values)).rows[0]:
    (await client.query(`INSERT INTO self_attendance_leave_requests(self_attendance_id,requested_date,leave_type,reason,status,approval_stage,approval_route,approval_chain,batch_id)
     VALUES($1,$2,$3,$4,'pending',$5,$6,$7::jsonb,$8) RETURNING *,requested_date::text AS requested_date`,values)).rows[0];
   await audit(client,before,after,employee,reason);items.push(after);
  }catch(e){if(e.status)e.message=`${date}: ${e.message}`;throw e;}
  notices.push(...await notify(client,items[0]));
  return items;
 });
 await push(notices);
 res.json({success:true,message:`${result.length} leave date${result.length===1?'':'s'} submitted for approval.`,data:body.dates===undefined?result[0]:result,requests_count:result.length,batch_id:batch});
});

const getBalance = endpoint(async (req, res) => {
  const date = String(req.query.date || todayIST());
  if (!validDate(date)) fail('Choose a valid balance date.');
  const all = await balances(pool, req.self_attendance.self_attendance_id, date);
  const byType = {};
  for (const entry of all) if (!byType[entry.leave_type] || entry.remaining < byType[entry.leave_type].remaining) byType[entry.leave_type] = entry;
  const off = await pool.query('SELECT self_attendance_week_off_days_at($1,$2::date) AS days', [req.self_attendance.self_attendance_id,date]);
  const chain=await hierarchy.resolve(pool,req.self_attendance.self_attendance_id);
  res.json({ success: true, data: { unpaid_available:true,approval_chain:chain,approval_mapping_ready:hierarchy.ready(chain),approval_route:chain.route, balance: Object.values(byType), week_off_days: off.rows[0]?.days || [], date } });
});

async function listRequests(req, res, team) {
  const reviewer=hierarchy.actor(req),actor=reviewer.id;
  const caps=team&&reviewer.kind==='self_attendance'?await capabilities(pool,actor):{};
  const month = String(req.query.month || '');
  const status = String(req.query.status || '');
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail('Choose a valid month.');
  if (status && !['pending','approved','rejected'].includes(status)) fail('Choose a valid status.');
  const grouped=team && req.query.grouped==='true';
  const access=team ? `(l.approval_chain @> $4::jsonb OR ($5::boolean AND EXISTS(SELECT 1 FROM self_attendance_site_access s WHERE s.self_attendance_id=(CASE WHEN $5::boolean THEN $1::text::uuid END) AND s.kothi_id=p.kothi_id)))` : 'l.self_attendance_id=$1::uuid';
  // Select complete, authorized batches; a date limit would split large requests.
  const prefix=grouped ? `WITH eligible AS (
    SELECT l.id,COALESCE(l.batch_id,l.id) AS group_id,l.status,l.requested_date,l.requested_at
    FROM self_attendance_leave_requests l JOIN self_attendance_employees p ON p.id=l.self_attendance_id WHERE ${access}
  ), selected AS (SELECT group_id FROM eligible
    WHERE ($2::text='' OR to_char(requested_date,'YYYY-MM')=$2) AND ($3::text='' OR status=$3)
    GROUP BY group_id ORDER BY MAX(requested_at) DESC,group_id LIMIT 100) ` : '';
  const { rows } = await pool.query(`${prefix}SELECT l.*,l.requested_date::text AS requested_date,p.full_name,p.emp_code,w.ward_name AS site_name,
    pm.full_name AS pm_reviewer_name,ho.full_name AS ho_reviewer_name,hod.full_name AS hod_reviewer_name,
    COALESCE(hod.full_name,ho.full_name,pm.full_name,u.name) AS reviewed_by_name,
    COALESCE((SELECT json_agg(log ORDER BY log.created_at,log.id) FROM
      (SELECT a.id,a.action,a.note,a.old_values,a.new_values,a.created_at,
        COALESCE(ap.full_name,au.name,a.actor_type) AS actor_name
        FROM self_attendance_leave_request_logs a LEFT JOIN self_attendance_employees ap ON ap.id=a.actor_self_attendance_id
        LEFT JOIN users au ON au.user_id=a.actor_user_id WHERE a.request_id=l.id) log),'[]'::json) AS history
    FROM self_attendance_leave_requests l JOIN self_attendance_employees p ON p.id=l.self_attendance_id
    LEFT JOIN wards w ON w.ward_id=p.kothi_id LEFT JOIN self_attendance_employees pm ON pm.id=l.pm_reviewer_id
    LEFT JOIN self_attendance_employees ho ON ho.id=l.ho_reviewer_id LEFT JOIN self_attendance_employees hod ON hod.id=l.hod_reviewer_id LEFT JOIN users u ON u.user_id=l.reviewed_by
    WHERE ${access}
      AND ${grouped ? 'COALESCE(l.batch_id,l.id) IN (SELECT group_id FROM selected)' : "($2::text='' OR to_char(l.requested_date,'YYYY-MM')=$2) AND ($3::text='' OR l.status=$3)"}
    ORDER BY l.requested_date DESC,l.requested_at DESC ${grouped ? '' : 'LIMIT 500'}`, team?[actor,month,status,JSON.stringify({steps:[{approvers:[{kind:reviewer.kind,id:actor}]}]}),!!caps.can_view]:[actor,month,status]);
  const data=[];for(const row of rows)data.push({...row,can_review:!!team&&await hierarchy.canReview(pool,row,reviewer,caps)});
  res.json({success:true,data,group_limit:grouped?100:undefined,capabilities:{...caps,delegated:rows.some(r=>r.approval_chain?.steps?.some(s=>s.approvers.some(p=>hierarchy.key(p)===hierarchy.key(reviewer))))}});
}
const getMyLeaveRequests = endpoint((req,res) => listRequests(req,res,false));
const getTeamRequests = endpoint((req,res) => listRequests(req,res,true));

const review=endpoint(async(req,res)=>{
 const reviewer=hierarchy.actor(req),decision=req.body.decision,note=String(req.body.note||'').trim();
 if(!/^[0-9a-f-]{36}$/i.test(req.params.id))fail('Invalid request ID.');
 if(!['allow','reject'].includes(decision)||note.length>2000||(decision==='reject'&&!note))fail('Choose allow/reject and provide a reason for rejection.');
 const notices=[];
 const after=await transaction(async client=>{
  const locked=await client.query('SELECT p.id FROM self_attendance_leave_requests l JOIN self_attendance_employees p ON p.id=l.self_attendance_id WHERE l.id=$1 FOR UPDATE OF p',[req.params.id]);
  if(!locked.rows.length)fail('Request unavailable.',403);
  const before=(await client.query('SELECT *,requested_date::text AS requested_date FROM self_attendance_leave_requests WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
  if(!await hierarchy.canReview(client,before,reviewer))fail('This request is not awaiting your approval.',403);
  if(before.requested_date<todayIST())fail('The leave date has passed. This request can no longer be approved.',409);
  if(decision==='allow'){
   await requireQuota(client,before.self_attendance_id,before.leave_type,before.requested_date,before.id);
   if((await client.query('SELECT 1 FROM self_attendance_records WHERE self_attendance_id=$1 AND date=$2 AND (punch_in IS NOT NULL OR attempted_punch_in IS NOT NULL)',[before.self_attendance_id,before.requested_date])).rows.length)fail('Attendance now exists for this date. Review and reject the leave request instead.',409);
   if((await client.query('SELECT self_attendance_is_week_off($1,$2::date) AS off',[before.self_attendance_id,before.requested_date])).rows[0].off)fail('This date is now an assigned Week Off. Reject the leave request to release its reserved balance.',409);
  }
  const chain=before.approval_chain?JSON.parse(JSON.stringify(before.approval_chain)):null,at=hierarchy.index(before);
  const pm=before.approval_stage==='pending_pm',hod=before.approval_stage==='pending_hod';
  const more=chain?at+1<chain.steps.length:pm;
  const status=decision==='reject'?'rejected':more?'pending':'approved',stage=decision==='reject'?'rejected':more?'pending_ho':'accepted';
  if(chain)chain.steps[at].decision={decision,actor:await hierarchy.person(client,reviewer),note:note||null,at:new Date().toISOString()};
  const prefix=hod?'hod':pm?'pm':'ho',values=[before.id,status,stage,note||null,chain?JSON.stringify(chain):null];
  const detail=reviewer.kind==='self_attendance'?`,${prefix}_reviewer_id=$6,${prefix}_reviewed_at=NOW(),${prefix}_note=$4`:'';
  if(detail)values.push(reviewer.id);
  const row=(await client.query(`UPDATE self_attendance_leave_requests SET status=$2,approval_stage=$3,reviewed_at=NOW(),review_note=$4,approval_chain=$5::jsonb ${detail} WHERE id=$1 RETURNING *,requested_date::text AS requested_date`,values)).rows[0];
  if(reviewer.kind==='self_attendance')await audit(client,before,row,reviewer.id,note);
  else await client.query(`INSERT INTO self_attendance_leave_request_logs(request_id,action,actor_type,actor_user_id,note,old_values,new_values) VALUES($1,$2,'employee',$3,$4,$5::jsonb,$6::jsonb)`,[row.id,decision==='reject'?'rejected':'approved',reviewer.userId,note||null,JSON.stringify(before),JSON.stringify(row)]);
  notices.push(...await notify(client,row));return row;
 });
 await push(notices);res.json({success:true,data:after});
});
const getReviewCapabilities=endpoint(async(req,res)=>{
 const who=hierarchy.actor(req),caps=who.kind==='self_attendance'?await capabilities(pool,who.id):{};
 const match=JSON.stringify({steps:[{approvers:[{kind:who.kind,id:who.id}]}]});
 const count=(await pool.query(`SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE status='pending')::int pending FROM
  (SELECT status,approval_chain FROM self_attendance_leave_requests UNION ALL SELECT status,approval_chain FROM self_attendance_half_days) r WHERE approval_chain @> $1::jsonb`,[match])).rows[0];
 const configured=(await pool.query('SELECT 1 FROM self_attendance_leave_hierarchies WHERE steps @> $1::jsonb LIMIT 1',[JSON.stringify([{kind:who.kind,id:who.id}])])).rows.length>0;
 res.json({success:true,...caps,can_view:!!caps.can_view||configured||count.total>0,pending_count:count.pending});
});
module.exports={requestLeave,getMyLeaveRequests,getBalance,getTeamRequests,review,getReviewCapabilities};
