const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(){
 const db=new PGlite();
 const query=async(sql,params)=>params?.length?db.query(sql,params):(await db.exec(sql)).at(-1)||{rows:[]};
 const pool={query,connect:async()=>({query,release(){}})};
 await db.exec(`CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT);
 CREATE TABLE zones(zone_id INT PRIMARY KEY,zone_name TEXT,city_id INT);
 CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
 CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT);
 CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,ward_id INT,self_attendance_enabled BOOLEAN DEFAULT FALSE);
 CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,kothi_id INT,is_active BOOLEAN DEFAULT TRUE);
 CREATE TABLE attendance(emp_id INT,date DATE,ward_id INT,punch_in_time TIMESTAMPTZ,punch_out_time TIMESTAMPTZ,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT);
 CREATE TABLE self_attendance_records(self_attendance_id UUID,date DATE,kothi_id INT,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT);
 CREATE TABLE self_attendance_site_access(self_attendance_id UUID,kothi_id INT);
 CREATE TABLE designation(designation_id INT,designation_name TEXT);
 CREATE TABLE self_attendance_designation_assignments(self_attendance_id UUID,designation_id INT);
 CREATE TABLE self_attendance_leave_requests(self_attendance_id UUID,requested_date DATE,status TEXT);
 CREATE TABLE self_attendance_notifications(id UUID DEFAULT gen_random_uuid(),self_attendance_id UUID,type TEXT,title TEXT,message TEXT,metadata JSONB);
 CREATE FUNCTION self_attendance_is_week_off(UUID,DATE) RETURNS BOOLEAN LANGUAGE SQL AS 'SELECT $2=''2026-11-29''::date';
 INSERT INTO cities VALUES(1,'City A'),(2,'City B');
 INSERT INTO zones VALUES(1,'Zone A',1),(2,'Zone B',2);
 INSERT INTO wards VALUES(1,'Site A',1,NULL),(2,'Site B',2,NULL),(3,'Site C',1,NULL);
 INSERT INTO designation VALUES(1,'Project Manager');
 INSERT INTO self_attendance_employees VALUES('${id(1)}','Head A','H1',1,TRUE),('${id(2)}','Head B','H2',2,TRUE),('${id(3)}','Asha','E3',1,TRUE),('${id(4)}','Other','E4',2,TRUE);
 INSERT INTO self_attendance_site_access VALUES('${id(1)}',1),('${id(1)}',3),('${id(2)}',2);
 INSERT INTO self_attendance_designation_assignments VALUES('${id(1)}',1),('${id(2)}',1);
 INSERT INTO employee VALUES(1,'Regular','R1',1,FALSE),(2,'Duplicate','E3',1,FALSE);
 INSERT INTO self_attendance_records SELECT '${id(3)}',d,1,d+TIME '09:00',CASE WHEN d='2026-11-30' THEN d+TIME '19:00' ELSE NULL END,d='2026-11-30',NULL FROM generate_series('2026-11-26'::date,'2026-11-30'::date,'1 day') d;
 INSERT INTO self_attendance_records VALUES('${id(4)}','2026-11-30',2,'2026-11-30 09:00',NULL,FALSE,NULL);
 INSERT INTO attendance SELECT 1,d,1,d+TIME '09:00',NULL,FALSE,NULL FROM generate_series('2026-11-28'::date,'2026-11-30'::date,'1 day') d;
 INSERT INTO attendance VALUES(2,'2026-11-30',1,'2026-11-30 09:00',NULL,FALSE,NULL);
 INSERT INTO self_attendance_leave_requests VALUES('${id(3)}','2026-11-27','approved');`);
 const pushes=[];let failPush=false;
 const deps={'fs':fs,'path':path,'../config/db':pool,'./selfAttendanceWeeklyOff':{todayIST:()=> '2026-12-01'},'./selfAttendanceLeaveSchema':{ensureSelfAttendanceLeaveSchema:async()=>{}},'./selfAttendancePushService':{sendPushToSelfAttendances:async(notices,regular)=>{pushes.push({notices,regular});if(failPush)throw new Error('provider down');return {sent:1};}}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../utils/punchoutAccountability.js'),'utf8'),{require:n=>{assert.ok(n in deps,n);return deps[n];},module,__dirname:path.join(__dirname,'../utils'),console,Date,Map,Set});
 const flow=module.exports;await flow.ensureSchema();
 return {db,pool,flow,pushes,setFailPush:v=>{failPush=v;}};
}
test('reports use attendance geography, deduplicate identity and employee-days, and enforce city/team scope',async()=>{
 const {db,pool,flow}=await fixture();try{
  const f=flow.filters({});
  const all=await flow.report(pool,{cities:null},f);
  assert.equal(all.summary.people,3);assert.equal(all.summary.missed_days,3);
  const city=await flow.report(pool,{cities:[1]},f);
  assert.equal(city.summary.people,2);assert.equal(city.heads.length,1);
  const team=await flow.report(pool,{actor:id(1)},f);
  assert.equal(team.summary.people,2);
  assert.ok(team.heads.every(h=>h.id!==id(2)),'team response must not leak heads assigned outside its sites');
  assert.equal((await flow.report(pool,{cities:[]},f)).data.length,0);
  assert.equal((await flow.report(pool,{cities:[1]},flow.filters({city_id:2}))).data.length,0);
  assert.equal((await flow.report(pool,{cities:[1]},flow.filters({search:'Regular'}))).summary.people,1);
  const dates=await flow.eligibility(pool,'self_attendance',id(3),1,'2026-11-30');
  assert.equal(dates.join(','),'2026-11-30,2026-11-28,2026-11-26','week off and approved leave are skipped');
  await db.exec("UPDATE attendance SET punch_out_time='2026-11-29 18:00' WHERE date='2026-11-29'");
  assert.equal((await flow.eligibility(pool,'regular','1',1,'2026-11-30')).length,1,'manual punch-out breaks run');
 }finally{await db.close();}
});
test('notify -> compulsory reason -> submit -> head review persists with ownership, duplicate and push failure guards',async()=>{
 const {db,pool,flow,pushes,setFailPush}=await fixture();try{
  const body={employee_kind:'self_attendance',employee_id:id(3),site_id:1};
  await assert.rejects(flow.createAction(id(2),{...body,action:'notify'}),e=>e.status===403);
  const notify=await flow.createAction(id(1),{...body,action:'notify'});
  assert.equal(notify.push_result.sent,1);
  await assert.rejects(flow.createAction(id(1),{...body,action:'notify'}),e=>e.status===409);
  await flow.respond('self_attendance',id(3),notify.id,{});
  assert.equal((await flow.pending('self_attendance',id(3))).length,0);
  const request=await flow.createAction(id(1),{...body,action:'ask_reason'});
  assert.equal(request.dates.length,3,'single-day report still requests full eligible streak');
  await assert.rejects(flow.createAction(id(1),{...body,action:'ask_reason'}),e=>e.status===409);
  await assert.rejects(flow.respond('self_attendance',id(4),request.id,{reason:'wrong employee'}),e=>e.status===404);
  await assert.rejects(flow.respond('self_attendance',id(3),request.id,{reason:' '}),e=>e.status===400);
  assert.equal((await flow.pending('self_attendance',id(3))).length,1,'empty reason does not dismiss request');
  const before=await db.query('SELECT count(*)::int n FROM self_attendance_notifications');
  setFailPush(true);
  const submitted=await flow.respond('self_attendance',id(3),request.id,{reason:'Network was unavailable at site.'});
  assert.ok(submitted.submitted_at);assert.equal((await flow.pending('self_attendance',id(3))).length,0);
  await flow.respond('self_attendance',id(3),request.id,{reason:'Changed response'});
  const after=await db.query('SELECT count(*)::int n FROM self_attendance_notifications');
  assert.equal(after.rows[0].n,before.rows[0].n+1,'retry must not duplicate Head notification');
  assert.equal((await db.query('SELECT reason FROM punchout_followups WHERE id=$1',[request.id])).rows[0].reason,'Network was unavailable at site.');
  await assert.rejects(flow.review(id(2),request.id),e=>e.status===404);
  assert.ok((await flow.review(id(1),request.id)).reviewed_at);
  const report=await flow.report(pool,{cities:[1]},flow.filters({}));
  assert.equal(report.summary.notified,1);assert.equal(report.summary.requested,1);assert.equal(report.summary.submitted,1);assert.equal(report.summary.pending,0);
  assert.equal(report.data.find(r=>r.employee_id===id(3)).status,'reviewed');
  assert.equal(report.heads[0].no_action,1);
  assert.equal((await flow.eligibility(pool,'self_attendance',id(3),1,'2026-11-30',true)).length,0,'answered dates are not requested again');
  const regular=await flow.createAction(id(1),{employee_kind:'regular',employee_id:'1',site_id:1,action:'ask_reason'});
  assert.equal((await flow.pending('regular',1)).length,1);assert.ok(pushes.some(p=>p.regular));
  await flow.respond('regular',1,regular.id,{reason:'Forgot to punch out.'});
  assert.equal((await flow.pending('regular',1)).length,0);
 }finally{await db.close();}
});
test('filter validation rejects future and malformed dates, invalid locations and unsafe IDs',async()=>{
 const {db,flow}=await fixture();try{
  for(const f of [{end_date:'2026-12-01'},{start_date:'2026-02-30'},{site_id:'1 OR TRUE'},{head_id:'wrong'},{status:'wrong'}])assert.throws(()=>flow.filters(f),e=>e.status===400);
 }finally{await db.close();}
});
