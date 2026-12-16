// Disposable PostgreSQL (PGlite), synthetic employees and mocked SMTP. No live DB or mail.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),http=require('node:http');
const {PGlite}=require('@electric-sql/pglite');
const express=require('express');
const locationSql='FROM wards w LEFT JOIN sectors sec ON sec.sector_id=w.sector_id LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,sec.zone_id) LEFT JOIN cities c ON c.city_id=z.city_id';
const id=n=>`c0000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function load(file,deps){const module={exports:{}};vm.runInNewContext(fs.readFileSync(file,'utf8'),{module,__dirname:path.dirname(path.resolve(file)),require:n=>{assert.ok(n in deps,n);return deps[n];},console,process:{env:{}},Date,Map,Set});return module.exports;}
const now='2026-12-13T14:30:00Z'; // 20:00 IST
const config=()=>({name:'MatrixTrack Update',recipients:['manager@example.test','hr@example.test'],send_time:'20:00',late_cutoff:'10:00',include_late:true,include_punchout:true,enabled:true,sites:[{site_id:1,mode:'all',employees:[]},{site_id:2,mode:'selected',employees:[`self:${id(4)}`]}]});
async function fixture(){
 const db=new PGlite(),mails=[];let locked=true,result={success:true,info:{messageId:'test-id'}},mailConfigured=true,ownerCities=[1];
 const query=async(sql,args=[])=>{
  if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked}]};
  if(sql.includes('pg_advisory_'))return {rows:[]};
  return args.length?db.query(sql,args):(await db.exec(sql)).at(-1)||{rows:[]};
 };
 const pool={query,connect:async()=>({query,release(){}})};
 await db.exec(`SET TIME ZONE 'America/Los_Angeles';
 CREATE TABLE users(user_id INT PRIMARY KEY,email TEXT,role TEXT,is_deleted BOOLEAN DEFAULT FALSE,permissions JSONB);
 INSERT INTO users VALUES(1,'admin@gmail.com','admin',FALSE,'{}'),(2,'other@example.test','admin',FALSE,'{}'),(3,'admin@gmail.com','admin',TRUE,'{}');
 CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT); INSERT INTO cities VALUES(1,'Indore'),(2,'Other city');
 CREATE TABLE zones(zone_id INT PRIMARY KEY,zone_name TEXT,city_id INT); INSERT INTO zones VALUES(1,'Office',1),(2,'Outside',2);
 CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
 CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT); INSERT INTO wards VALUES(1,'Site A',1,NULL),(2,'Site B',1,NULL),(3,'Outside scope',2,NULL);
 CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,kothi_id INT,is_active BOOLEAN DEFAULT TRUE,city_id INT DEFAULT 1,zone_id INT DEFAULT 1,ward_id INT DEFAULT 1);
 CREATE TABLE self_attendance_records(id SERIAL PRIMARY KEY,self_attendance_id UUID,date DATE,kothi_id INT,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT,punch_approval_status TEXT DEFAULT 'accepted',attempted_punch_in TIMESTAMPTZ,punch_in_latitude FLOAT,punch_in_longitude FLOAT,punch_out_latitude FLOAT,punch_out_longitude FLOAT,punch_in_photo_url TEXT,punch_out_photo_url TEXT,ward_id INT,city_id INT,zone_id INT);
 CREATE TABLE self_attendance_leave_requests(id SERIAL PRIMARY KEY,self_attendance_id UUID,requested_date DATE,leave_type TEXT,status TEXT,requested_at TIMESTAMPTZ,reviewed_at TIMESTAMPTZ,review_note TEXT,reviewed_by INT,pm_reviewer_id UUID,ho_reviewer_id UUID,hod_reviewer_id UUID);
 CREATE TABLE self_attendance_records_blocks(self_attendance_id UUID,is_blocked BOOLEAN,updated_at TIMESTAMPTZ);
 CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,ward_id INT,is_deleted BOOLEAN DEFAULT FALSE,is_active BOOLEAN DEFAULT TRUE,self_attendance_enabled BOOLEAN DEFAULT FALSE);
 CREATE TABLE attendance(attendance_id SERIAL PRIMARY KEY,emp_id INT,date DATE,ward_id INT,punch_in_time TIMESTAMP,punch_out_time TIMESTAMP,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT);
 INSERT INTO employee(emp_id,name,emp_code,ward_id) VALUES(1,'Regular late','R1',1),(2,'Mirrored identity','E1',1),(3,'Inactive regular','R3',1),(4,'Future punch','R4',1); UPDATE employee SET is_active=FALSE WHERE emp_id=3;
 INSERT INTO attendance(emp_id,date,ward_id,punch_in_time,punch_out_time) VALUES(1,'2026-12-13',1,'2026-12-13 10:01','2026-12-13 18:00'),(2,'2026-12-13',1,'2026-12-13 10:05',NULL),(3,'2026-12-13',1,'2026-12-13 11:00',NULL),(4,'2026-12-13',1,'2026-12-13 21:00',NULL);`);
 for(let n=1;n<=8;n++)await db.query('INSERT INTO self_attendance_employees(id,full_name,emp_code,kothi_id,is_active) VALUES($1,$2,$3,$4,$5)',[id(n),n===1?'<img src=x onerror=alert(1)>':`Person ${n}`,'E'+n,[4,5].includes(n)?2:n===8?3:1,n!==7]);
 await db.query('INSERT INTO self_attendance_employees(id,full_name,emp_code,kothi_id,is_active) VALUES($1,$2,$3,$4,$5)',[id(10),'Person 10','E10',1,true]);
 await db.exec(`INSERT INTO self_attendance_records(self_attendance_id,date,kothi_id,punch_in,punch_out,auto_punched_out,punch_approval_status,out_address,attempted_punch_in) VALUES
 ('${id(1)}','2026-12-13',1,'2026-12-13 10:00+05:30','2026-12-13 18:00+05:30',FALSE,'accepted',NULL,NULL),
 ('${id(2)}','2026-12-13',1,'2026-12-13 10:00:01+05:30',NULL,FALSE,'accepted',NULL,NULL),
 ('${id(3)}','2026-12-13',1,'2026-12-13 09:00+05:30','2026-12-13 18:00+05:30',TRUE,'accepted','Auto Punch-Out (System)',NULL),
 ('${id(4)}','2026-12-13',2,'2026-12-13 09:00+05:30',NULL,FALSE,'accepted',NULL,NULL),
 ('${id(5)}','2026-12-13',2,'2026-12-13 11:00+05:30',NULL,FALSE,'accepted',NULL,NULL),
 ('${id(6)}','2026-12-13',1,NULL,NULL,FALSE,'pending_hod',NULL,'2026-12-13 11:00+05:30'),
 ('${id(7)}','2026-12-13',1,'2026-12-13 11:00+05:30',NULL,FALSE,'accepted',NULL,NULL),
 ('${id(8)}','2026-12-13',3,'2026-12-13 11:00+05:30',NULL,FALSE,'accepted',NULL,NULL),
 ('${id(10)}','2026-12-13',1,NULL,NULL,FALSE,'rejected',NULL,'2026-12-13 11:00+05:30');`);
 const access=require('../utils/attendanceEmailAccess');
 const module=load('utils/attendanceEmailReports.js',{fs,path,'../config/db':pool,'./emailService':{sendEmail:async()=>{throw Error('Unexpected real mail');}},'./siteAttendanceReminders':{locationSql},'./selfAttendanceRecordsIdentity':require('../utils/selfAttendanceRecordsIdentity'),'./attendanceBlockReporting':require('../utils/attendanceBlockReporting'),'./attendanceEmailAccess':access,'../middleware/cityScope':{buildCityScopeForUser:async user=>({all:false,ids:user.permissions?.assigned_cities||[1]})}});
 const flow=module.createService({db:pool,configured:()=>mailConfigured,ownerScope:async()=>ownerCities,mail:async(...args)=>{mails.push(args);return result;}});
 await flow.ensureSchema();
 return {db,pool,flow,module,mails,setResult:r=>{result=r;},setLocked:v=>{locked=v;},setConfigured:v=>{mailConfigured=v;},setOwnerCities:v=>{ownerCities=v;}};
}
test('mixed site coverage, strict 10:00 cutoff, timezone, inactive/mirrored/rejected exclusion and no attendance mutations',async()=>{
 const f=await fixture();try{
  const before=await f.db.query('SELECT * FROM self_attendance_records ORDER BY id');
  const r=await f.flow.save(null,config(),1,[1]);const s=await f.flow.preview(r,now,[1]);
  assert.equal(s.covered,8);assert.equal(s.present,6);assert.equal(s.late,3);assert.equal(s.pending,3);assert.equal(s.auto_closed,1);
  assert.deepEqual(Array.from(s.employees,p=>p.employee_key).sort(),['regular:1',`self:${id(2)}`,`self:${id(3)}`,`self:${id(4)}`,`self:${id(6)}`].sort());
  assert.equal(s.employees.find(p=>p.employee_key==='regular:1').punch_in_time,'10:01:00');
  assert.equal(s.employees.find(p=>p.employee_key===`self:${id(6)}`).punch_in_time,'11:00:00');
  assert.equal((await f.flow.employees(1,[1])).filter(p=>p.employee_key==='regular:2').length,0);
  assert.deepEqual(await f.db.query('SELECT * FROM self_attendance_records ORDER BY id'),before);
  await f.db.query("UPDATE self_attendance_records SET punch_in='2026-12-13 10:00:00.001+05:30' WHERE self_attendance_id=$1",[id(1)]);
  assert.equal((await f.flow.preview(r,now,[1])).late,4,'Fractional seconds after cutoff are late');
 }finally{await f.db.close();}
});
test('late-only emails say nobody is late at zero and list only late employees otherwise',async()=>{
 const f=await fixture();try{
  const r=await f.flow.save(null,{
   ...config(),include_punchout:false,sites:[
    {site_id:1,mode:'selected',employees:[`self:${id(1)}`,`self:${id(2)}`,`self:${id(6)}`]},
    {site_id:2,mode:'all',employees:[]}
   ]
  },1,[1]);
  await f.flow.dispatch(r.id,{manual:true,cities:[1],now:'2026-12-13T04:30:00Z'});
  const [, ,text,html]=f.mails[0];
  for(const body of [text,html]){
   assert.match(body,/Covered employees: 5/);
   assert.match(body,/Employees with punch-in: 2/);
   assert.match(body,/Arrived after 10:00 AM \(IST\): 0 — Nobody is late\./);
   assert.doesNotMatch(body,/Person [2456]|img src=x/);
  }
  const late = f.module.render(await f.flow.preview(r,'2026-12-13T04:37:10Z',[1]));
  for(const body of [late.text,late.html]){
   assert.match(body,/Person 2.*Late arrival/);
   assert.doesNotMatch(body,/Person [456]|img src=x|Nobody is late/);
  }
  const withConsideration = f.module.render(await f.flow.preview(r,now,[1]));
  for(const body of [withConsideration.text,withConsideration.html]){
   assert.match(body,/Person 2.*Late arrival/);
   assert.match(body,/Person 6.*Late arrival/);
  }
 }finally{await f.db.close();}
});
test('reviewed identity aliases count once using the real existing report projection',async()=>{
 const f=await fixture();try{
  const group=require('../config/selfAttendanceRecordsIdentities')[0];
  for(const [i,uuid] of group.profileIds.entries())await f.db.query('INSERT INTO self_attendance_employees(id,full_name,emp_code,kothi_id) VALUES($1,$2,$3,1)',[uuid,'Reviewed identity','Alias'+i]);
  await f.db.query("INSERT INTO self_attendance_records(self_attendance_id,date,kothi_id,punch_in) VALUES($1,'2026-12-13',1,'2026-12-13 10:30+05:30')",[group.profileIds[1]]);
  const people=await f.flow.employees(1,[1]);assert.equal(people.filter(p=>p.name==='Reviewed identity').length,1);
  const r=await f.flow.save(null,{...config(),sites:[{site_id:1,mode:'selected',employees:[`self:${group.primaryId}`]}]},1,[1]);
  const s=await f.flow.preview(r,now,[1]);assert.equal(s.covered,1);assert.equal(s.late,1);assert.equal(s.pending,1);assert.equal(s.employees[0].employee_key,`self:${group.primaryId}`);
 }finally{await f.db.close();}
});
test('scheduled dispatch rechecks real owner authorization and scope, saving adopts the active owner',async()=>{
 const f=await fixture();try{
  let r=await f.flow.save(null,config(),1,[1]);
  const ownerFlow=f.module.createService({db:f.pool,configured:()=>true,mail:async()=>({success:true})});
  await f.db.query('UPDATE users SET is_deleted=TRUE WHERE user_id=1');
  await assert.rejects(ownerFlow.dispatch(r.id,{now}),e=>e.status===403);
  await f.db.query("UPDATE users SET is_deleted=FALSE,permissions='{\"assigned_cities\":[2]}' WHERE user_id=1");
  await assert.rejects(ownerFlow.dispatch(r.id,{now}),e=>e.status===403);
  await f.db.query("INSERT INTO users(user_id,email,role) VALUES(4,'mtadmin@apricitydigital.in','admin')");
  r=await f.flow.save(r.id,r,4,[1]);assert.equal(r.created_by,1);assert.equal(r.owner_id,4);
  assert.equal((await ownerFlow.dispatch(r.id,{now})).accepted,2);
 }finally{await f.db.close();}
});
test('whole-site membership is dynamic; selected membership is fixed, transferred punches use recorded site, people counted once',async()=>{
 const f=await fixture();try{
  let r=await f.flow.save(null,config(),1,[1]);
  await f.db.query('INSERT INTO self_attendance_employees(id,full_name,emp_code,kothi_id) VALUES($1,$2,$3,1)',[id(9),'New person','E9']);
  assert.equal((await f.flow.preview(r,now,[1])).covered,9);
  await f.db.query('UPDATE self_attendance_employees SET kothi_id=2 WHERE id=$1',[id(2)]);
  assert.ok((await f.flow.preview(r,now,[1])).employees.some(p=>p.employee_key===`self:${id(2)}`));
  await f.db.query("INSERT INTO self_attendance_records(self_attendance_id,date,kothi_id,punch_in) VALUES($1,'2026-12-13',2,'2026-12-13 11:00+05:30')",[id(2)]);
  r=await f.flow.save(r.id,{...r,sites:[{site_id:1,mode:'all',employees:[]},{site_id:2,mode:'all',employees:[]}]},1,[1]);
  const s=await f.flow.preview(r,now,[1]);assert.equal(s.employees.filter(p=>p.employee_key===`self:${id(2)}`).length,1);
 }finally{await f.db.close();}
});
test('invalid config, out-of-scope sites, foreign selections and stale edits are rejected transactionally',async()=>{
 const f=await fixture();try{
  for(const change of [{send_time:'25:00'},{recipients:['bad\r\nBcc:x@x.test']},{sites:[]},{include_late:false,include_punchout:false}])assert.throws(()=>f.module.validate({...config(),...change}));
  await assert.rejects(f.flow.save(null,{...config(),sites:[{site_id:3,mode:'all',employees:[]}]},1,[1]),e=>e.status===403);
  await assert.rejects(f.flow.save(null,{...config(),sites:[{site_id:1,mode:'selected',employees:[`self:${id(5)}`]}]},1,[1]),e=>e.status===400);
  const r=await f.flow.save(null,config(),1,[1]);await f.flow.save(r.id,{...r,name:'Changed'},1,[1]);
  await assert.rejects(f.flow.save(r.id,r,1,[1]),e=>e.status===409);
  assert.equal((await f.flow.list([2])).length,0);
  assert.equal((await f.db.query('SELECT COUNT(*)::int n FROM attendance_email_audit')).rows[0].n,2);
 }finally{await f.db.close();}
});
test('daily send is per-recipient, frozen, duplicate-safe, reports zeros and HTML-escapes names',async()=>{
 const f=await fixture();try{
  let r=await f.flow.save(null,config(),1,[1]);const first=await f.flow.dispatch(r.id,{manual:true,cities:[1],actor:1,now});
  assert.equal(first.accepted,2);assert.equal(f.mails.length,2);assert.equal(f.mails[0][0],'manager@example.test');assert.match(f.mails[0][1],/^MatrixTrack Update/);
  r=await f.flow.save(r.id,{...r,recipients:['new@example.test'],late_cutoff:'09:00'},1,[1]);
  await f.flow.dispatch(r.id,{manual:true,cities:[1],now});assert.equal(f.mails.length,2,'Edits cannot create a second daily batch');
  const history=await f.flow.history(r.id,[1]);assert.equal(history.length,2);assert.equal(history[0].snapshot.cutoff,'10:00');assert.equal(history[0].snapshot.late,3);
  await f.flow.dispatch(r.id,{manual:true,cities:[1],now:'2026-12-14T14:30:00Z'});assert.equal(f.mails.length,3);assert.match(f.mails[2][2],/No matching attendance exceptions/);
  const rendered=f.module.render({name:'<script>x</script>',date:'2026-12-13',as_of:now,cutoff:'10:00',covered:1,present:1,late:1,pending:0,auto_closed:0,include_late:true,include_punchout:true,employees:[{name:'<img src=x>',site_name:'A & B',employee_key:'x',late:true,punch_in_time:'10:01:00'}]});
  assert.ok(!rendered.html.includes('<script>'));assert.ok(!rendered.html.includes('<img'));assert.match(rendered.html,/&lt;img/);assert.match(rendered.html,/A &amp; B/);
 }finally{await f.db.close();}
});
test('provider rejection and uncertain acceptance are recorded without automatic duplicate retries',async()=>{
 const f=await fixture();try{
  const r=await f.flow.save(null,config(),1,[1]);f.setResult({success:false,error:{responseCode:550}});
  assert.equal((await f.flow.dispatch(r.id,{manual:true,cities:[1],now})).failed,2);
  await f.flow.dispatch(r.id,{manual:true,cities:[1],now});assert.equal(f.mails.length,2);
  f.setResult({success:false,error:{code:'ETIMEDOUT'}});
  assert.equal((await f.flow.dispatch(r.id,{manual:true,cities:[1],now:'2026-12-14T14:30:00Z'})).unknown,2);
  await f.flow.run('2026-12-14T14:31:00Z');assert.equal(f.mails.length,4);
  f.setConfigured(false);await assert.rejects(f.flow.dispatch(r.id,{manual:true,now}),e=>e.status===503);
 }finally{await f.db.close();}
});
test('scheduler follows IST, pause, one-hour restart window, owner scope and multi-process guard',async()=>{
 const f=await fixture();try{
  const r=await f.flow.save(null,config(),1,[1]);
  await f.flow.run('2026-12-13T14:29:00Z');assert.equal(f.mails.length,0);
  f.setLocked(false);await f.flow.run(now);assert.equal(f.mails.length,0);await assert.rejects(f.flow.dispatch(r.id,{manual:true,now}),e=>e.status===409);
  f.setLocked(true);await f.flow.run('2026-12-13T14:40:00Z');assert.equal(f.mails.length,2);
  await f.flow.run('2026-12-14T15:31:00Z');assert.equal(f.mails.length,2,'No late next-day backfill');
  await f.flow.save(r.id,{...r,enabled:false},1,[1]);await f.flow.run('2026-12-14T14:30:00Z');assert.equal(f.mails.length,2);
  const current=await f.flow.getReport(r.id,[1]);await f.flow.save(r.id,{...current,enabled:true},1,[1]);f.setOwnerCities([2]);
  await assert.rejects(f.flow.dispatch(r.id,{now:'2026-12-14T14:30:00Z'}),e=>e.status===403);
 }finally{await f.db.close();}
});
test('hidden prior-month blocked punches are excluded and old snapshots cannot cross changed city scope',async()=>{
 const f=await fixture();try{
  let r=await f.flow.save(null,config(),1,[1]);
  await f.db.query('INSERT INTO self_attendance_records_blocks VALUES($1,TRUE,$2)',[id(2),'2026-11-01T00:00:00Z']);
  assert.equal((await f.flow.preview(r,now,[1])).late,2);
  await f.flow.dispatch(r.id,{manual:true,cities:[1],now});
  r=await f.flow.save(r.id,{...r,sites:[{site_id:3,mode:'all',employees:[]}]},1,null);
  assert.equal((await f.flow.history(r.id,[2])).length,0);
  await assert.rejects(f.flow.dispatch(r.id,{manual:true,cities:[2],now}),e=>e.status===403);
 }finally{await f.db.close();}
});
test('API gates Super Admin before data reads and applies server city scope to preview/history/send',async()=>{
 const f=await fixture();let server;try{
  const router=load('routes/attendanceEmailReportRoutes.js',{express,'../config/db':f.pool,'../middleware/authMiddleware':(req,res,next)=>{req.user={user_id:Number(req.headers['x-user'])};next();},'../middleware/cityScope':{attachCityScope:(req,res,next)=>{req.cityScope={all:false,ids:[1]};next();}},'../utils/attendanceEmailAccess':require('../utils/attendanceEmailAccess'),'../utils/attendanceEmailReports':f.flow});
  const app=express();app.use(express.json());app.use('/',router);server=http.createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const call=async(url,user=1,method='GET',body)=>{const response=await fetch(`http://127.0.0.1:${server.address().port}${url}`,{method,headers:{'x-user':String(user),'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return {status:response.status,data:await response.json()};};
  assert.equal((await call('/',2)).status,403);assert.equal((await call('/',3)).status,403);
  const made=await call('/',1,'POST',config());assert.equal(made.status,201);const r=made.data.data;
  assert.equal((await call(`/${r.id}/preview`,1,'POST')).status,200);assert.equal((await call(`/${r.id}/history`)).status,200);
  assert.equal((await call('/sites/3/employees')).status,403);assert.equal((await call('/bad/history')).status,400);
  assert.equal((await call('/',1,'POST',{...config(),sites:[{site_id:3,mode:'all',employees:[]}]})).status,403);
 }finally{if(server)await new Promise(resolve=>server.close(resolve));await f.db.close();}
});
