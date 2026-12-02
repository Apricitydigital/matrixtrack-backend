const router=require('express').Router(),pool=require('../config/db');
const auth=require('../middleware/authMiddleware');
const {attachCityScope}=require('../middleware/cityScope');
const {authorize,getPermissionCityFilter}=require('../middleware/permissionMiddleware');
const {ensureSelfAttendanceLeaveSchema}=require('../utils/selfAttendanceLeaveSchema');
const h=require('../utils/leaveHierarchy');
const {withAttendanceBlocks}=require('../utils/selfAttendanceRecordsBlock');
const {sendPushToSelfAttendances}=require('../utils/selfAttendancePushService');
const moduleName='self-attendance-leave-hierarchy';
const wrap=fn=>async(req,res,next)=>{try{await fn(req,res,next);}catch(e){if(!e.status)console.error('[Leave hierarchy]',e.message);res.status(e.status||500).json({success:false,message:e.status?e.message:'Unable to manage leave approval hierarchy.'});}};
router.use(auth,attachCityScope);
router.use(wrap(async(req,res,next)=>{
 const user=(await pool.query('SELECT user_id,name,role,permissions,is_deleted FROM users WHERE user_id=$1',[req.user?.user_id||req.user?.id||req.user?.userId])).rows[0];
 const p=typeof user?.permissions==='string'?JSON.parse(user.permissions):user?.permissions;
 if(!user||!['admin','supervisor'].includes(user.role)||user.is_deleted||p?.is_active===false)return res.status(403).json({success:false,message:'Active admin or delegated supervisor required.'});
 req.hierarchyActor=user;await ensureSelfAttendanceLeaveSchema();next();
}));
const scope=(req,action='view')=>getPermissionCityFilter(req,moduleName,action);
async function visible(req,db=pool,action='view',lock=false){
 if(!/^[0-9a-f-]{36}$/i.test(req.params.id||''))h.fail('Invalid employee ID.');
 const row=(await db.query(`SELECT p.id,p.full_name,p.emp_code,p.is_active FROM self_attendance_employees p
  LEFT JOIN wards w ON w.ward_id=p.kothi_id LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id),p.zone_id)
  WHERE p.id=$1 AND ($2::int[] IS NULL OR COALESCE(p.city_id,z.city_id)=ANY($2)) ${lock?'FOR UPDATE OF p':''}`,[req.params.id,scope(req,action)])).rows[0];
 if(!row)h.fail('Employee is outside your assigned city access.',404);return row;
}
async function transaction(fn){const c=await pool.connect();try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
function version(req,before){if(!Object.hasOwn(req.body||{},'expected_updated_at')||(req.body.expected_updated_at??null)!==(before?.version??null))h.fail('Hierarchy changed. Refresh the employee before saving.',409);}
router.get('/approvers',authorize(moduleName,'view'),wrap(async(req,res)=>{
 const q=String(req.query.search||'').trim();if(q.length<2)return res.json({success:true,data:[]});if(q.length>100)h.fail('Search must be at most 100 characters.');
 const rows=(await pool.query(`SELECT * FROM (
  SELECT 'self_attendance'::text kind,p.id::text id,p.full_name name,p.emp_code,p.mobile phone FROM self_attendance_employees p WHERE p.is_active=TRUE
  UNION ALL SELECT DISTINCT 'regular',e.emp_id::text,e.name,e.emp_code,e.phone FROM employee e JOIN users u ON u.emp_code=e.emp_code
   WHERE NOT COALESCE(e.self_attendance_enabled,FALSE) AND NOT COALESCE(u.is_deleted,FALSE) AND u.role IN ('employee','user')
   AND COALESCE(u.permissions->>'is_active','true')<>'false' AND NOT EXISTS(SELECT 1 FROM self_attendance_employees p WHERE p.emp_code=e.emp_code)
 ) people WHERE name ILIKE '%'||$1||'%' OR emp_code ILIKE '%'||$1||'%' OR phone ILIKE '%'||$1||'%' ORDER BY name,kind,id LIMIT 30`,[q])).rows;
 res.json({success:true,data:rows});
}));
router.get('/',authorize(moduleName,'view'),wrap(async(req,res)=>{
 const q=String(req.query.search||'').trim();if(q.length>100)h.fail('Search must be at most 100 characters.');
 const ids={};for(const key of ['city_id','zone_id','site_id']){const value=String(req.query[key]||'');if(value&&(!/^\d+$/.test(value)||Number(value)<1||Number(value)>2147483647))h.fail('Invalid location filter.');ids[key]=value?Number(value):null;}
 const page=Math.max(1,Math.min(100000,parseInt(req.query.page,10)||1));
 const geography=`FROM self_attendance_employees p LEFT JOIN wards w ON w.ward_id=p.kothi_id
  LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id),p.zone_id)
  LEFT JOIN cities c ON c.city_id=COALESCE(p.city_id,z.city_id)`;
 const allowed=scope(req);
 // Location choices stay city-scoped and independent of search/page/selected filters.
 const locations=(await pool.query(`SELECT DISTINCT COALESCE(p.city_id,z.city_id) city_id,c.city_name,z.zone_id,z.zone_name,w.ward_id site_id,w.ward_name site_name
  ${geography} WHERE ($1::int[] IS NULL OR COALESCE(p.city_id,z.city_id)=ANY($1))`,[allowed])).rows;
 const result=await pool.query(`WITH employee_page AS (
  SELECT p.id,p.full_name,p.emp_code,p.mobile,p.is_active,COALESCE(p.city_id,z.city_id) city_id,c.city_name,z.zone_id,z.zone_name,w.ward_id site_id,w.ward_name site_name,
   m.steps custom_steps,m.updated_at::text mapping_version,COUNT(*) OVER()::int total
  ${geography} LEFT JOIN self_attendance_leave_hierarchies m ON m.self_attendance_id=p.id
  WHERE ($1::int[] IS NULL OR COALESCE(p.city_id,z.city_id)=ANY($1)) AND ($2='' OR p.full_name ILIKE '%'||$2||'%' OR p.emp_code ILIKE '%'||$2||'%' OR p.mobile ILIKE '%'||$2||'%')
   AND ($4::int IS NULL OR COALESCE(p.city_id,z.city_id)=$4) AND ($5::int IS NULL OR z.zone_id=$5) AND ($6::int IS NULL OR w.ward_id=$6)
  ORDER BY p.full_name,p.id LIMIT 25 OFFSET $3
 ) SELECT ep.*,last_punch.punch_in last_punch_in,last_punch.punch_out last_punch_out,COALESCE(last_punch.auto_punched_out,FALSE) last_punch_out_auto
 FROM employee_page ep LEFT JOIN LATERAL (
  SELECT a.punch_in,a.punch_out,COALESCE(a.auto_punched_out,FALSE) OR LOWER(COALESCE(a.out_address,'')) LIKE '%auto punch%' auto_punched_out
  FROM self_attendance_records a WHERE a.self_attendance_id=ep.id AND a.punch_in IS NOT NULL
  ORDER BY a.punch_in DESC,a.date DESC LIMIT 1
 ) last_punch ON TRUE ORDER BY ep.full_name,ep.id`,[allowed,q,(page-1)*25,ids.city_id,ids.zone_id,ids.site_id]);
 // Exact stored profile IDs above deliberately keep duplicate logins distinguishable.
 // Block badges use the same reviewed-alias rules as employee punch enforcement.
 const rows=await withAttendanceBlocks(result.rows);
 const data=await Promise.all(rows.map(async row=>{const defaults=await h.resolve(pool,row.id,{defaultOnly:true});let effective=defaults,error=null;
  if(row.custom_steps)try{effective=await h.resolve(pool,row.id);}catch(e){if(!e.status)throw e;error=e.message;effective={mode:'custom',steps:row.custom_steps.map((p,i)=>({label:i?'Final approver':'First approver',approvers:[p]}))};}
  return {...row,default_chain:defaults,effective_chain:effective,mapping_error:error,ready:!error&&h.ready(effective)};
 }));
 const unique=(key,name)=>[...new Map(locations.filter(p=>p[key]).map(p=>[p[key],{id:p[key],name:p[name],city_id:p.city_id,zone_id:p.zone_id}])).values()].sort((a,b)=>String(a.name||'').localeCompare(String(b.name||'')));
 const total=result.rows[0]?.total||0;res.json({success:true,data,filters:{cities:unique('city_id','city_name'),zones:unique('zone_id','zone_name'),sites:unique('site_id','site_name')},pagination:{page,total,pages:Math.max(1,Math.ceil(total/25))}});
}));

async function save(req,res,reset){
 const data=await transaction(async c=>{
  const employee=await visible(req,c,'write',true);
  const before=(await c.query('SELECT steps,updated_at::text version FROM self_attendance_leave_hierarchies WHERE self_attendance_id=$1',[employee.id])).rows[0];version(req,before);
  let steps=null;if(reset)await c.query('DELETE FROM self_attendance_leave_hierarchies WHERE self_attendance_id=$1',[employee.id]);
  else{steps=await h.validateSteps(c,employee.id,req.body.steps);await c.query(`INSERT INTO self_attendance_leave_hierarchies(self_attendance_id,steps,updated_by) VALUES($1,$2::jsonb,$3)
    ON CONFLICT(self_attendance_id) DO UPDATE SET steps=EXCLUDED.steps,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[employee.id,JSON.stringify(steps),req.hierarchyActor.user_id]);}
  await c.query(`INSERT INTO self_attendance_leave_hierarchy_logs(self_attendance_id,actor_user_id,actor_name,action,old_values,new_values) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)`,[employee.id,req.hierarchyActor.user_id,req.hierarchyActor.name,reset?'reset':'updated',before?JSON.stringify(before.steps):null,steps?JSON.stringify(steps):null]);
  return {employee_id:employee.id,steps};
 });res.json({success:true,data,message:reset?'Default site hierarchy restored for new requests.':'Employee hierarchy saved for new requests.'});
}
router.put('/:id',authorize(moduleName,'write'),wrap((req,res)=>save(req,res,false)));
router.delete('/:id',authorize(moduleName,'write'),wrap((req,res)=>save(req,res,true)));
router.get('/:id/history',authorize(moduleName,'view'),wrap(async(req,res)=>{
 await visible(req);
 const rows=(await pool.query(`SELECT * FROM (
  SELECT id,actor_name,action,NULL::text note,old_values,new_values,created_at FROM self_attendance_leave_hierarchy_logs WHERE self_attendance_id=$1
  UNION ALL SELECT a.id,COALESCE(u.name,'Admin'),a.action,a.note,a.old_values,a.new_values,a.created_at FROM self_attendance_leave_request_logs a
   JOIN self_attendance_leave_requests l ON l.id=a.request_id LEFT JOIN users u ON u.user_id=a.actor_user_id
   WHERE l.self_attendance_id=$1 AND a.action='reassigned'
 ) history ORDER BY created_at DESC,id DESC LIMIT 100`,[req.params.id])).rows;res.json({success:true,data:rows});
}));
router.get('/:id/pending',authorize(moduleName,'view'),wrap(async(req,res)=>{
 await visible(req);const rows=(await pool.query(`SELECT id,requested_date::text requested_date,leave_type,approval_stage,approval_route,approval_chain
  FROM self_attendance_leave_requests WHERE self_attendance_id=$1 AND status='pending' ORDER BY requested_date,id LIMIT 500`,[req.params.id])).rows;
 for(const row of rows)if(!row.approval_chain)row.approval_chain=await h.resolve(pool,req.params.id,{defaultOnly:true,route:row.approval_route});
 res.json({success:true,data:rows});
}));
router.post('/:id/requests/:request/reassign',authorize(moduleName,'write'),wrap(async(req,res)=>{
 if(!/^[0-9a-f-]{36}$/i.test(req.params.request||''))h.fail('Invalid request ID.');
 const note=String(req.body.note||'').trim();if(note.length<3||note.length>2000)h.fail('Enter a reassignment reason between 3 and 2000 characters.');
 const data=await transaction(async c=>{
  const target=await visible(req,c,'write',true);
  const before=(await c.query('SELECT *,requested_date::text requested_date FROM self_attendance_leave_requests WHERE id=$1 AND self_attendance_id=$2 FOR UPDATE',[req.params.request,target.id])).rows[0];
  if(!before||before.status!=='pending')h.fail('Request is no longer pending.',409);
  const p=await h.person(c,req.body.approver);if(p.kind==='self_attendance'&&p.id===target.id)h.fail('An employee cannot approve their own leave.');
  const chain=before.approval_chain?JSON.parse(JSON.stringify(before.approval_chain)):await h.resolve(c,target.id,{defaultOnly:true,route:before.approval_route});
  const at=h.index(before);
  if(at===1&&!chain.steps[0]?.decision&&before.pm_reviewer_id){const old=(await c.query('SELECT id::text,full_name name,emp_code FROM self_attendance_employees WHERE id=$1',[before.pm_reviewer_id])).rows[0];chain.steps[0].decision={decision:'allow',actor:{...old,kind:'self_attendance'},note:before.pm_note,at:before.pm_reviewed_at};}
  if(chain.steps.slice(0,at).some(s=>s.decision?.actor&&h.key(s.decision.actor)===h.key(p)))h.fail('The final approver must differ from the completed first approver.');
  if(at===0&&chain.steps.length>1&&!chain.steps[1].approvers.some(a=>h.key(a)!==h.key(p)))h.fail('The first and final approvers must be different employees.');
  if(!chain.steps[at])h.fail('Unable to resolve this pending approval stage.',409);
  chain.mode='custom';chain.steps[at].approvers=[p];
  const row=(await c.query(`UPDATE self_attendance_leave_requests SET approval_chain=$2::jsonb,approval_route='custom' WHERE id=$1 RETURNING *,requested_date::text requested_date`,[before.id,JSON.stringify(chain)])).rows[0];
  await c.query(`INSERT INTO self_attendance_leave_request_logs(request_id,action,actor_type,actor_user_id,note,old_values,new_values) VALUES($1,'reassigned','admin',$2,$3,$4::jsonb,$5::jsonb)`,[row.id,req.hierarchyActor.user_id,note,JSON.stringify(before),JSON.stringify(row)]);
  return {row,notices:await h.notices(c,row)};
 });
 for(const regular of [false,true]){const notices=data.notices.filter(n=>!!n.regular===regular);if(notices.length)try{await sendPushToSelfAttendances(notices,regular);}catch(e){console.warn('[Leave reassignment push]',e.message);}}
 res.json({success:true,data:data.row});
}));
module.exports=router;
