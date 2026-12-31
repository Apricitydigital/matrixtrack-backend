// Isolated PostgreSQL and mocked push provider; no live DB, Firebase or messages.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm'),http=require('http'),{PassThrough}=require('stream'),express=require('express');
const {PGlite}=require('@electric-sql/pglite');
const id=n=>`c0000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function load(file,deps){const module={exports:{}};vm.runInNewContext(fs.readFileSync(file,'utf8'),{module,__dirname:path.dirname(path.resolve(file)),require:n=>{assert.ok(n in deps,n);return deps[n];},console,process:{env:{}},Date,Map,Set});return module.exports;}
async function fixture({messageHelpers=require('../utils/siteReminderMessages')}={}){
 const db=new PGlite();const pushes=[];let fail=false,locked=true;
 const query=async(sql,args=[])=>{
  if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked}]};
  if(sql.includes('pg_advisory_'))return {rows:[]};
  return args.length?db.query(sql,args):(await db.exec(sql)).at(-1)||{rows:[]};
 };
 const pool={query,connect:async()=>({query,release(){}})};
 await db.exec(`CREATE TABLE users(user_id INT PRIMARY KEY,email TEXT,role TEXT,is_deleted BOOLEAN DEFAULT FALSE,permissions JSONB);
  INSERT INTO users(user_id,email,role) VALUES(1,'admin@gmail.com','admin'),(2,'other@example.test','admin'),(3,'admin@gmail.com','employee'),(4,'admin@gmail.com','admin');UPDATE users SET is_deleted=TRUE WHERE user_id=4;
  CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT);INSERT INTO cities VALUES(1,'Indore'),(2,'Other city');
  CREATE TABLE zones(zone_id INT PRIMARY KEY,zone_name TEXT,city_id INT);INSERT INTO zones VALUES(1,'Zone A',1),(2,'Zone B',2);
  CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
  CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT);INSERT INTO wards VALUES(1,'Human Matrix',1,NULL),(2,'Other site',1,NULL),(3,'Outside scope',2,NULL);
  CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,emp_code TEXT,is_active BOOLEAN DEFAULT TRUE,reminder_enabled BOOLEAN DEFAULT TRUE,city_id INT DEFAULT 1,zone_id INT DEFAULT 1,ward_id INT DEFAULT 1,kothi_id INT DEFAULT 1);
  CREATE TABLE self_attendance_records(self_attendance_id UUID,date DATE,kothi_id INT,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ);
  CREATE TABLE self_attendance_leave_requests(self_attendance_id UUID,requested_date DATE,status TEXT);
  CREATE TABLE self_attendance_holidays(holiday_date DATE,city_id INT,zone_id INT,ward_id INT,kothi_id INT);
  CREATE FUNCTION self_attendance_is_week_off(UUID,DATE) RETURNS BOOLEAN LANGUAGE SQL AS $$ SELECT $1='${id(7)}'::uuid $$;
  CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,ward_id INT,is_deleted BOOLEAN DEFAULT FALSE,is_active BOOLEAN DEFAULT TRUE);
  CREATE TABLE attendance(emp_id INT,date DATE,ward_id INT,punch_in_time TIMESTAMPTZ,punch_out_time TIMESTAMPTZ);
  INSERT INTO employee(emp_id,name,emp_code,ward_id) VALUES(1,'Regular','R1',1),(2,'Duplicate','E1',1);
  INSERT INTO attendance VALUES(1,'2026-12-08',1,'2026-12-08 09:00+05:30',NULL),(2,'2026-12-08',1,'2026-12-08 09:00+05:30',NULL);`);
 for(let n=1;n<=10;n++)await db.query('INSERT INTO self_attendance_employees(id,emp_code) VALUES($1,$2)',[id(n),'E'+n]);
 await db.exec(`UPDATE self_attendance_employees SET kothi_id=2 WHERE emp_code='E2';UPDATE self_attendance_employees SET is_active=FALSE WHERE emp_code='E4';UPDATE self_attendance_employees SET reminder_enabled=FALSE WHERE emp_code='E5';
  INSERT INTO self_attendance_records VALUES('${id(1)}','2026-12-08',1,'2026-12-08 09:00+05:30',NULL),('${id(2)}','2026-12-08',2,'2026-12-08 09:00+05:30',NULL),('${id(3)}','2026-12-08',1,'2026-12-08 09:00+05:30','2026-12-08 17:00+05:30'),('${id(4)}','2026-12-08',1,'2026-12-08 09:00+05:30',NULL),('${id(5)}','2026-12-08',1,'2026-12-08 09:00+05:30',NULL);
  INSERT INTO self_attendance_leave_requests VALUES('${id(6)}','2026-12-08','approved');
  UPDATE self_attendance_employees SET kothi_id=3 WHERE emp_code='E8';
  INSERT INTO self_attendance_holidays VALUES('2026-12-08',1,NULL,NULL,3);`);
 const flow=load('utils/siteAttendanceReminders.js',{fs,path,'./siteReminderMessages':messageHelpers,'../config/db':pool,'./punchoutAccountability':{ensureSchema:async()=>{}},'./selfAttendancePushService':{sendPushToSelfAttendances:async(rows,regular)=>{pushes.push({rows,regular});return fail?{sent:0,failed:1}:{sent:rows.length,failed:0};}}});
 await db.exec(fs.readFileSync('db/migrations/20261231_self_attendance_half_days.sql','utf8'));
 await flow.ensureSchema();await db.exec(fs.readFileSync('db/migrations/20261208_site_attendance_reminders.sql','utf8'));
 await db.exec(fs.readFileSync('db/migrations/20261209_site_reminder_messages.sql','utf8'));
 return {db,pool,flow,pushes,setFail:value=>{fail=value;},setLocked:value=>{locked=value;}};
}
const now='2026-12-08T13:10:00Z'; // 18:40 IST
const settings={punch_in_enabled:false,punch_in_time:'09:30',punch_out_enabled:true,punch_out_time:'18:40',expected_updated_at:null};
test('only explicitly scheduled site sends at 18:40 IST, open punches only, no duplicate identity or daily repeats',async()=>{
 const f=await fixture();try{
  const before=await f.db.query('SELECT * FROM self_attendance_records');
  assert.equal((await f.flow.run({now})).queued,0,'Unconfigured sites are OFF');
  await f.flow.saveSettings(1,settings,1,[1]);
  assert.equal((await f.flow.run({now:'2026-12-08T13:09:00Z'})).queued,0);
  const sent=await f.flow.run({now});assert.equal(sent.eligible,2);assert.equal(sent.sent,2);assert.equal(f.pushes.length,2);
  assert.deepEqual(f.pushes.map(p=>p.rows[0].self_attendance_id).sort(),['1',id(1)].sort());assert.ok(f.pushes.some(p=>p.regular));
  assert.equal((await f.flow.run({now})).queued,0);assert.equal((await f.flow.run({site:1,type:'punch-out',actor:1,cities:[1],now})).queued,0);
  assert.equal(f.pushes.length,2);assert.deepEqual(await f.db.query('SELECT * FROM self_attendance_records'),before);
  assert.equal(f.pushes[0].rows[0].message,f.pushes[1].rows[0].message,'Random selection is shared by all eligible recipients');
  await assert.rejects(f.flow.saveSettings(1,settings,1,[1]),e=>e.status===409,'Stale saves rejected');
  await assert.rejects(f.flow.saveSettings(3,settings,1,[1]),e=>e.status===404,'City scope enforced');
 }finally{await f.db.close();}
});
test('Send now targets one OFF site; retries recheck punch state, use original attendance site and respect personal opt-out',async()=>{
 const f=await fixture();try{
  f.setFail(true);const first=await f.flow.run({site:1,type:'punch-out',cities:[1],actor:1,now});assert.equal(first.failed,2);
  await f.db.query('UPDATE self_attendance_records SET punch_out=$1 WHERE self_attendance_id=$2',[now,id(1)]);
  f.setFail(false);const retry=await f.flow.run({now:'2026-12-08T13:11:00Z'});assert.equal(retry.sent,1);assert.equal(retry.skipped,1);
  await f.db.query('UPDATE self_attendance_employees SET kothi_id=1 WHERE id=$1',[id(2)]);
  const site2=await f.flow.run({site:2,type:'punch-out',cities:[1],actor:1,now});assert.equal(site2.sent,1,'Open attendance stays at original site despite transfer');
  assert.equal(f.pushes.at(-1).rows[0].self_attendance_id,id(2));
  await assert.rejects(f.flow.run({site:3,type:'punch-out',cities:[1],actor:1,now}),e=>e.status===404);
  f.setLocked(false);assert.equal((await f.flow.run({now})).busy,true);await assert.rejects(f.flow.run({site:1,type:'punch-out',now}),e=>e.status===409);
 }finally{await f.db.close();}
});
test('punch-in excludes already marked, approved leave, approved second half, weekly off, holiday, opt-out and inactive accounts',async()=>{
 const f=await fixture();try{
  await f.db.query("INSERT INTO self_attendance_employees(id,emp_code) VALUES($1,'E11')",[id(11)]);
  await f.db.query(`INSERT INTO self_attendance_half_days(self_attendance_id,requested_date,half,at_time,reason,status,approval_stage,approval_route,approval_chain,batch_id) VALUES($1,'2026-12-08','second','14:30','Test','approved','accepted','pm_ho','{}',gen_random_uuid())`,[id(11)]);
  const result=await f.flow.run({site:1,type:'punch-in',cities:[1],actor:1,now:'2026-12-08T04:00:00Z'});
  assert.equal(result.eligible,2);assert.deepEqual(f.pushes.map(p=>p.rows[0].self_attendance_id).sort(),[id(9),id(10)]);
  assert.equal((await f.flow.run({now:'2026-12-08T14:00:00Z'})).queued,0,'Does not catch up hours later');
  for(const value of ['24:00','18:99','6:40'])assert.throws(()=>f.flow.validateSettings({...settings,punch_out_time:value}));
 }finally{await f.db.close();}
});
test('site templates persist fixed selection, survive older schedule saves and remain isolated from other sites',async()=>{
 const f=await fixture();try{
  const messageSettings=require('../utils/siteReminderMessages').defaultMessageSettings();
  const out=messageSettings['punch-out'];out.mode='fixed';out.fixed_id=out.messages[4].id;out.messages[4].title='Indore sign-off';out.messages[4].message='Site se jaane se pehle punch out kar lo.';
  await f.flow.saveSettings(1,{...settings,message_settings:messageSettings},1,[1]);
  const version=(await f.db.query('SELECT updated_at::text version FROM site_attendance_reminder_settings WHERE site_id=1')).rows[0].version;
  await f.flow.saveSettings(1,{...settings,punch_out_time:'18:45',expected_updated_at:version},1,[1]);
  const result=await f.flow.run({site:1,type:'punch-out',actor:1,cities:[1],now});assert.equal(result.sent,2);assert.equal(result.messages[0].mode,'fixed');
  assert.ok(f.pushes.every(p=>p.rows[0].title==='MatrixTrack | Indore sign-off'&&p.rows[0].message===out.messages[4].message));
  assert.equal((await f.db.query('SELECT message_settings FROM site_attendance_reminder_settings WHERE site_id=2')).rows.length,0,'Other site settings are not written');
  const bad=JSON.parse(JSON.stringify(messageSettings));bad['punch-out'].messages[0].title='';
  const current=(await f.db.query('SELECT updated_at::text version FROM site_attendance_reminder_settings WHERE site_id=1')).rows[0].version;
  await assert.rejects(f.flow.saveSettings(1,{...settings,message_settings:bad,expected_updated_at:current},1,[1]),e=>e.status===400);
 }finally{await f.db.close();}
});
test('random message is chosen once for the site/day and reused for retries and later eligible recipients',async()=>{
 const helpers=require('../utils/siteReminderMessages');let choices=0;
 const f=await fixture({messageHelpers:{...helpers,chooseMessage:config=>helpers.chooseMessage(config,()=>choices++%2===0?0:0.99)}});try{
  const messageSettings=helpers.defaultMessageSettings();messageSettings['punch-out'].messages.forEach((m,i)=>{m.enabled=i<2;});
  await f.flow.saveSettings(1,{...settings,message_settings:messageSettings},1,[1]);
  f.setFail(true);await f.flow.run({now});const first=f.pushes[0].rows[0].message;assert.equal(choices,1);
  await f.db.query("INSERT INTO self_attendance_records VALUES($1,'2026-12-08',1,'2026-12-08 18:40+05:30',NULL)",[id(9)]);
  f.setFail(false);const retry=await f.flow.run({now:'2026-12-08T13:11:00Z'});assert.equal(retry.sent,3);assert.equal(choices,1);
  assert.ok(f.pushes.every(p=>p.rows[0].message===first));assert.equal((await f.db.query('SELECT COUNT(*)::int n FROM site_attendance_reminder_batches')).rows[0].n,1);
 }finally{await f.db.close();}
});
test('daily recovery window, next-day reset, scheduled cancellation and bounded provider retry',async()=>{
 const f=await fixture();try{
  await f.flow.saveSettings(1,settings,1,[1]);f.setFail(true);
  assert.equal((await f.flow.run({now:'2026-12-08T13:17:00Z'})).queued,2,'7 minute restart recovery');
  await f.db.query('UPDATE site_attendance_reminder_settings SET punch_out_enabled=FALSE WHERE site_id=1');
  const stopped=await f.flow.run({now:'2026-12-08T13:18:00Z'});assert.equal(stopped.sent,0);assert.equal(stopped.failed,0);
  assert.equal((await f.db.query("SELECT COUNT(*)::int n FROM site_attendance_reminder_deliveries WHERE status='cancelled'")).rows[0].n,2);
  // An explicit manual action can retry an unsent/cancelled reminder even on an OFF site.
  assert.equal((await f.flow.run({site:1,type:'punch-out',actor:1,cities:[1],now:'2026-12-08T13:19:00Z'})).failed,2);
  await f.flow.run({now:'2026-12-08T13:20:00Z'});await f.flow.run({now:'2026-12-08T13:21:00Z'});
  const failures=(await f.db.query('SELECT attempts,status FROM site_attendance_reminder_deliveries')).rows;assert.ok(failures.every(d=>d.attempts===3&&d.status==='failed'));
  const count=f.pushes.length;await f.flow.run({now:'2026-12-08T13:22:00Z'});assert.equal(f.pushes.length,count,'No fourth automatic attempt');
  await f.db.query('UPDATE site_attendance_reminder_settings SET punch_out_enabled=TRUE WHERE site_id=1');
  await f.db.query("INSERT INTO self_attendance_records VALUES($1,'2026-12-09',1,'2026-12-09 09:00+05:30',NULL)",[id(1)]);
  f.setFail(false);const next=await f.flow.run({now:'2026-12-09T13:10:00Z'});assert.equal(next.sent,1,'Fresh day gets its own reminder');assert.equal(f.pushes.at(-1).rows[0].metadata.reminder_date,'2026-12-09');
  await f.db.query("INSERT INTO self_attendance_records VALUES($1,'2026-12-10',1,'2026-12-10 09:00+05:30',NULL)",[id(1)]);
  assert.equal((await f.flow.run({now:'2026-12-10T13:26:00Z'})).queued,0,'16 minutes later is outside recovery');
 }finally{await f.db.close();}
});
function request(app,url,{method='GET',user=1,body}={}){return new Promise((resolve,reject)=>{const req=new http.IncomingMessage(new PassThrough());req.method=method;req.url=url;const bytes=body?Buffer.from(JSON.stringify(body)):null;req.headers={'x-user':String(user),...(bytes?{'content-type':'application/json','content-length':String(bytes.length)}:{})};const res=new http.ServerResponse(req),chunks=[];res.write=c=>{chunks.push(Buffer.from(c));return true;};res.end=c=>{if(c)chunks.push(Buffer.from(c));resolve({code:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())});return res;};app.handle(req,res,reject);if(bytes)req.push(bytes);req.push(null);});}
test('API checks fresh Superadmin identity, city scope, saved settings, invalid times and delivery counts',async()=>{
 const f=await fixture();try{
  const route=load('routes/siteAttendanceReminderRoutes.js',{express,'../config/db':f.pool,'../middleware/authMiddleware':(req,res,next)=>{req.user={user_id:Number(req.headers['x-user']),email:'admin@gmail.com',role:'admin'};next();},'../middleware/cityScope':{attachCityScope:(req,res,next)=>{req.cityScope={all:false,ids:[1]};next();}},'../utils/siteAttendanceReminders':{...f.flow,run:opts=>f.flow.run({...opts,now})},'../utils/firebasePush':{firebaseStatus:()=>({configured:true,project_id:'test-project'})}});
  const app=express();app.use(express.json());app.use(route);
  for(const user of [2,3,4])assert.equal((await request(app,'/',{user})).code,403);
  const list=await request(app,'/');assert.equal(list.code,200);assert.equal(list.body.data.length,2);assert.equal(list.body.firebase.project_id,'test-project');
  assert.equal(list.body.data[0].message_settings['punch-out'].messages.length,20);
  assert.equal((await request(app,'/1',{method:'PATCH',body:settings})).code,200);
  assert.equal((await request(app,'/1',{method:'PATCH',body:{...settings,punch_out_time:'99:99'}})).code,400);
  assert.equal((await request(app,'/3/send',{method:'POST',body:{type:'punch-out'}})).code,404);
  const send=await request(app,'/1/send',{method:'POST',body:{type:'punch-out'}});assert.equal(send.code,200);assert.equal(send.body.data.sent,2);
  assert.equal((await request(app,'/1/send',{method:'POST',body:{type:'broadcast'}})).code,400);
 }finally{await f.db.close();}
});
