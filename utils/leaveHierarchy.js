const {capabilities,PM_ROLES}=require('./selfAttendancePunchCutoff');
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const key=p=>`${p.kind}:${p.id}`;
const actor=req=>req.leaveActor||{kind:'self_attendance',id:req.self_attendance.self_attendance_id};
const index=request=>request.approval_stage==='pending_ho'?1:0;
async function person(db,p){
 if(!p||!['regular','self_attendance'].includes(p.kind))fail('Select an active employee with a working app login.');
 let row;
 if(p.kind==='self_attendance'){
  if(!/^[0-9a-f-]{36}$/i.test(String(p.id)))fail('Invalid approver.');
  row=(await db.query('SELECT id::text,full_name AS name,emp_code FROM self_attendance_employees WHERE id=$1 AND is_active=TRUE',[p.id])).rows[0];
 }else{
  if(!/^\d+$/.test(String(p.id)))fail('Invalid approver.');
  row=(await db.query(`SELECT e.emp_id::text id,e.name,e.emp_code,u.user_id FROM employee e JOIN users u ON u.emp_code=e.emp_code
   WHERE e.emp_id=$1 AND ($2::int IS NULL OR u.user_id=$2) AND NOT COALESCE(e.self_attendance_enabled,FALSE) AND NOT COALESCE(u.is_deleted,FALSE)
   AND u.role IN ('employee','user') AND COALESCE(u.permissions->>'is_active','true')<>'false'
   AND NOT EXISTS(SELECT 1 FROM self_attendance_employees p WHERE p.emp_code=e.emp_code) ORDER BY u.user_id LIMIT 1`,[p.id,p.userId??null])).rows[0];
 }
 if(!row)fail('Approver is inactive or has no eligible MatrixTrack app login.');
 return {...row,kind:p.kind,id:String(row.id)};
}
async function validateSteps(db,employee,steps){
 if(!Array.isArray(steps)||steps.length!==2)fail('Choose a first and a final approver.');
 const people=[];for(const p of steps)people.push(await person(db,p));
 if(people.some(p=>p.kind==='self_attendance'&&p.id===employee))fail('An employee cannot approve their own leave.');
 if(key(people[0])===key(people[1]))fail('The first and final approvers must be different employees.');
 return people;
}
async function resolve(db,employee,{defaultOnly=false,route}={}){
 if(!defaultOnly){const configured=(await db.query('SELECT steps,updated_at FROM self_attendance_leave_hierarchies WHERE self_attendance_id=$1',[employee])).rows[0];
  if(configured){const steps=await validateSteps(db,employee,configured.steps);return {mode:'custom',route:'custom',updated_at:configured.updated_at,steps:steps.map((p,i)=>({label:i?'Final approver':'First approver',approvers:[p]}))};}}
 const caps=await capabilities(db,employee),toHod=route?route==='hod':caps.ho,roles=toHod?['Head of Department']:[...PM_ROLES,'HO Coordinator'];
 const eligible=(await db.query(`SELECT DISTINCT r.id::text,r.full_name AS name,r.emp_code,d.designation_name FROM self_attendance_employees p
 JOIN self_attendance_site_access s ON s.kothi_id=p.kothi_id JOIN self_attendance_employees r ON r.id=s.self_attendance_id AND r.is_active=TRUE
 JOIN self_attendance_designation_assignments da ON da.self_attendance_id=r.id JOIN designation d ON d.designation_id=da.designation_id
 WHERE p.id=$1 AND r.id<>p.id AND d.designation_name=ANY($2::text[]) ORDER BY name,r.id::text,d.designation_name`,[employee,roles])).rows;
 const step=(label,names)=>({label,approvers:eligible.filter(p=>names.includes(p.designation_name)).filter((p,i,rows)=>rows.findIndex(a=>a.id===p.id)===i).map(({designation_name,...p})=>({...p,kind:'self_attendance'}))});
 return {mode:'default',route:toHod?'hod':'pm_ho',steps:toHod?[step('Head of Department',['Head of Department'])]:[step('Project Head',PM_ROLES),step('HO Coordinator',['HO Coordinator'])]};
}
function ready(chain){return chain.steps.length>0&&chain.steps.every(s=>s.approvers.length)&& (chain.steps.length===1||chain.steps[0].approvers.some(a=>chain.steps[1].approvers.some(b=>key(a)!==key(b))));}
async function canReview(db,request,reviewer,caps){
 if(request.status!=='pending'||(reviewer.kind==='self_attendance'&&request.self_attendance_id===reviewer.id))return false;
 if(request.approval_chain){
  const at=index(request),steps=request.approval_chain.steps||[],step=steps[at];
  if(!step?.approvers.some(p=>key(p)===key(reviewer)))return false;
  if(steps.slice(0,at).some(s=>s.decision?.actor&&key(s.decision.actor)===key(reviewer)))return false;
  try{await person(db,reviewer);}catch(e){if(e.status)return false;throw e;}
  if(request.approval_chain.mode==='custom')return true;
 }
 if(reviewer.kind!=='self_attendance')return false;
 caps=caps||await capabilities(db,reviewer.id);
 if(!(request.approval_stage==='pending_hod'?caps.hod:request.approval_stage==='pending_pm'?caps.pm:request.approval_stage==='pending_ho'&&caps.ho&&request.pm_reviewer_id!==reviewer.id))return false;
 return (await db.query(`SELECT 1 FROM self_attendance_employees p JOIN self_attendance_site_access s ON s.kothi_id=p.kothi_id WHERE p.id=$1 AND s.self_attendance_id=$2`,[request.self_attendance_id,reviewer.id])).rows.length>0;
}
async function notices(db,request){
 const result=[];const name=(await db.query('SELECT full_name FROM self_attendance_employees WHERE id=$1',[request.self_attendance_id])).rows[0]?.full_name||'Employee';
 const chain=request.approval_chain||await resolve(db,request.self_attendance_id);const step=chain.steps[index(request)];
 const dates=request.batch_id?(await db.query(`SELECT requested_date::text AS date,status,approval_stage FROM self_attendance_leave_requests WHERE batch_id=$1 AND self_attendance_id=$2 ORDER BY requested_date`,[request.batch_id,request.self_attendance_id])).rows:[];
 const summary=dates.length?`${dates.length} dates: ${dates.filter(d=>d.status==='approved').length} approved, ${dates.filter(d=>d.status==='pending').length} pending, ${dates.filter(d=>d.status==='rejected').length} rejected.`:'';
 const store=async(person,type,title,message,metadata)=>{
  if(request.batch_id){
   metadata={...metadata,batch_id:request.batch_id};
   const existing=(await db.query(`SELECT id FROM self_attendance_notifications WHERE self_attendance_id=$1 AND type=$2 AND metadata->>'batch_id'=$3 AND metadata->>'stage'=$4 ORDER BY created_at DESC LIMIT 1`,[person,type,request.batch_id,metadata.stage])).rows[0];
   if(existing)return (await db.query(`UPDATE self_attendance_notifications SET title=$2,message=$3,metadata=$4,is_read=FALSE WHERE id=$1 RETURNING *`,[existing.id,title,message,metadata])).rows[0];
  }
  return (await db.query(`INSERT INTO self_attendance_notifications(self_attendance_id,type,title,message,metadata) VALUES($1,$2,$3,$4,$5) RETURNING *`,[person,type,title,message,metadata])).rows[0];
 };
 if(request.status==='pending')for(const p of step?.approvers||[]){
  if((p.kind==='self_attendance'&&p.id===request.self_attendance_id)||chain.steps.slice(0,index(request)).some(s=>s.decision?.actor&&key(s.decision.actor)===key(p)))continue;
  const title='Leave request awaiting review',message=dates.length?`${name}: ${summary}`:`${name} has requested leave for ${String(request.requested_date).slice(0,10)}.`,metadata={request_id:request.id,batch_id:request.batch_id,stage:request.approval_stage,kind:'team-leave'};
  if(p.kind==='self_attendance')result.push(await store(p.id,'leave-request',title,message,metadata));
  else result.push({self_attendance_id:p.id,regular:true,title,message,metadata,type:'leave-request'});
 }
 const message=dates.length?summary:request.status==='pending'?`Leave request is awaiting ${step?.label||'approval'}.`:`Leave ${request.status}.`;
 result.push(await store(request.self_attendance_id,'leave-review','Leave request update',message,{request_id:request.id,stage:'batch',kind:'leave-review'}));
 return result;
}
module.exports={actor,key,index,person,validateSteps,resolve,ready,canReview,notices,fail};

