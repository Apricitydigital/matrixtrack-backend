const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),http=require('node:http');
const {PassThrough}=require('node:stream'),express=require('express');
const {PGlite}=require('@electric-sql/pglite');
const person='00000000-0000-4000-8000-000000000001',outside='00000000-0000-4000-8000-000000000002';
function load(file,deps){const module={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),{module,require:n=>{assert.ok(n in deps,n);return deps[n];},console,Date,Map,Set,Number,JSON});return module.exports;}
function request(app,url,{user=2,method='GET',body}={}){return new Promise((resolve,reject)=>{
 const req=new http.IncomingMessage(new PassThrough());req.method=method;req.url=url;const bytes=body===undefined?null:Buffer.from(JSON.stringify(body));req.headers={'x-user':String(user),...(bytes?{'content-type':'application/json','content-length':String(bytes.length)}:{})};
 const res=new http.ServerResponse(req),chunks=[];res.write=c=>{chunks.push(Buffer.from(c));return true;};res.end=c=>{if(c)chunks.push(Buffer.from(c));try{resolve({code:res.statusCode,data:JSON.parse(Buffer.concat(chunks).toString())});}catch(e){reject(e);}return res;};
 app.handle(req,res,reject);if(bytes)req.push(bytes);req.push(null);
});}
test('allocation access, city scope, atomic quota changes, audit and current leave balance are linked',async()=>{
 const db=new PGlite();const query=async(sql,args)=>args?.length?db.query(sql,args):(await db.exec(sql)).at(-1)||{rows:[]};const pool={query,connect:async()=>({query,release(){}})};
 try{
  await db.exec(`CREATE TABLE users(user_id INT PRIMARY KEY,name TEXT,role TEXT,permissions JSONB,is_deleted BOOLEAN DEFAULT FALSE);
   INSERT INTO users VALUES(1,'Owner','admin',NULL,FALSE),(2,'Writer','admin','{"is_active":true,"modules":{"self_attendance_leave_allocation":"write"}}',FALSE),
    (3,'Reader','admin','{"modules":{"self_attendance_leave_allocation":"view"}}',FALSE),(4,'Denied','admin','{"modules":{}}',FALSE),
    (5,'Inactive','admin','{"is_active":false,"modules":{"self_attendance_leave_allocation":"write"}}',FALSE),(6,'Deleted','admin',NULL,TRUE);
   CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT);INSERT INTO cities VALUES(1,'City A'),(2,'City B');
   CREATE TABLE zones(zone_id INT PRIMARY KEY,zone_name TEXT,city_id INT);INSERT INTO zones VALUES(1,'Zone A',1),(2,'Zone B',2);
   CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
   CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT);INSERT INTO wards VALUES(1,'Site A',1,NULL),(2,'Site B',2,NULL);
   CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,mobile TEXT,is_active BOOLEAN,city_id INT,kothi_id INT);
   INSERT INTO self_attendance_employees VALUES('${person}','Asha','E01','9000000001',TRUE,1,1),('${outside}','Outside','E02','9000000002',TRUE,2,2);
   CREATE TABLE self_attendance_leave_allocations(self_attendance_id UUID,leave_type TEXT,period TEXT,allocated_count INT,created_by INT,updated_by INT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),PRIMARY KEY(self_attendance_id,leave_type,period));
   INSERT INTO self_attendance_leave_allocations(self_attendance_id,leave_type,period,allocated_count,created_by,updated_by) VALUES('${person}','CASUAL','monthly',3,1,1);
   CREATE TABLE self_attendance_week_off(self_attendance_id UUID PRIMARY KEY,week_off_days INT[],created_by INT,updated_by INT,updated_by_self_attendance UUID,effective_from DATE,updated_at TIMESTAMPTZ DEFAULT NOW());
   INSERT INTO self_attendance_week_off VALUES('${person}',ARRAY[0],1,1,NULL,'2026-01-01',NOW());
   CREATE TABLE self_attendance_leave_allocation_logs(id SERIAL PRIMARY KEY,self_attendance_id UUID,actor_user_id INT,actor_name TEXT,change_summary TEXT,old_values JSONB,new_values JSONB,created_at TIMESTAMPTZ DEFAULT NOW());
   CREATE TABLE self_attendance_leave_requests(id UUID,self_attendance_id UUID,leave_type TEXT,requested_date DATE,status TEXT);
   INSERT INTO self_attendance_leave_requests VALUES(gen_random_uuid(),'${person}','CASUAL',(NOW() AT TIME ZONE 'Asia/Kolkata')::date,'approved'),(gen_random_uuid(),'${person}','CASUAL',(NOW() AT TIME ZONE 'Asia/Kolkata')::date,'pending');`);
  const permissions=load('middleware/permissionMiddleware.js',{'../config/db':pool,'../utils/userCityAccess':{fetchUserCityAccess:async()=>({all:false,ids:[1]}),invalidateCityAccessCache(){}}});
  const controller=load('controllers/selfAttendanceLeaveAllocationsController.js',{'../config/db':pool,'../utils/logger':{error(){}},'../middleware/permissionMiddleware':permissions});
  const noop=(req,res)=>res.json({success:true});const reports=Object.fromEntries(['getAttendanceList','getAttendanceSummary','getDateRangeAttendanceSummary','getDateRangeAttendanceDetails','getEmployeesList','getEmployeeAttendance'].map(n=>[n,noop]));
  const management=Object.fromEntries(['getLeaveRequests','approveLeaveRequest','rejectLeaveRequest','getHolidayCalendar','createHoliday','deleteHoliday','getHolidayLogs'].map(n=>[n,noop]));
  const router=load('routes/selfAttendanceReportsRoutes.js',{'express':express,'../config/db':pool,'../middleware/authMiddleware':(req,res,next)=>{req.user={user_id:Number(req.headers['x-user']),role:'admin'};next();},'../middleware/cityScope':{attachCityScope:(req,res,next)=>{req.cityScope={all:req.user.user_id===1,ids:[1]};next();}},'../middleware/permissionMiddleware':permissions,'../utils/attendanceSiteRemarks':{createSiteRemarksHandler:()=> (req,res,next)=>next()},'../controllers/selfAttendanceReportsController':reports,'../controllers/selfAttendanceLeaveManagementController':management,'../controllers/selfAttendanceLeaveAllocationsController':controller});
  const app=express();app.use(express.json());app.use(router);
  const directory='/self-attendance-leave/allocation-employees',endpoint='/self-attendance-leave/allocations/'+person;
  for(const user of [4,5,6])assert.equal((await request(app,directory,{user})).code,403,'no permission, inactive or deleted account denied');
  const list=await request(app,directory);assert.equal(list.code,200);assert.equal(list.data.data.length,1);assert.equal(list.data.data[0].id,person);assert.equal(list.data.data[0].allocations[0].allocated_count,3,'employees without requests remain configurable');
  assert.equal((await request(app,directory+'?city_id=2')).data.pagination.total,0);
  assert.equal((await request(app,directory+'?search=missing')).data.pagination.total,0);
  assert.equal((await request(app,directory,{user:1})).data.pagination.total,2,'owner retains all cities');
  assert.equal((await request(app,endpoint,{user:3})).code,200);
  assert.equal((await request(app,endpoint,{user:3,method:'PUT',body:{allocations:[]}})).code,403);
  assert.equal((await request(app,endpoint.replace(person,outside))).code,404);
  assert.equal((await request(app,endpoint.replace(person,outside)+'/logs')).code,404);
  assert.equal((await request(app,endpoint.replace(person,outside),{method:'PUT',body:{allocations:[]}})).code,404);
  assert.equal((await request(app,endpoint,{method:'PUT',body:{allocations:[],week_off_days:[]}})).code,403,'quota write does not grant Week Off write');
  const old=[{leave_type:'CASUAL',period:'monthly',allocated_count:3}];
  for(const allocations of [[{leave_type:'CASUAL',period:'monthly',allocated_count:1.5}],[{leave_type:'CASUAL',period:'monthly',allocated_count:-1}],[{leave_type:'CASUAL',period:'monthly',allocated_count:''}],[...old,...old]])assert.equal((await request(app,endpoint,{method:'PUT',body:{allocations}})).code,400,'invalid input cannot partially save');
  const next=[{leave_type:'CASUAL',period:'monthly',allocated_count:6},{leave_type:'MEDICAL',period:'yearly',allocated_count:10}];
  const saved=await request(app,endpoint,{method:'PUT',body:{allocations:next,replace_allocations:true,expected_allocations:old}});assert.equal(saved.code,200);assert.equal(saved.data.data.allocations.length,2);
  const history=await request(app,endpoint+'/logs');assert.equal(history.data.data.length,1);assert.equal(history.data.data[0].actor_name,'Writer');assert.equal(history.data.data[0].old_values.allocations[0].allocated_count,3);assert.equal(history.data.data[0].new_values.allocations[0].allocated_count,6);
  assert.equal((await request(app,endpoint,{method:'PUT',body:{allocations:old,replace_allocations:true,expected_allocations:old}})).code,409,'stale editor cannot overwrite another allocation');
  assert.deepEqual((await db.query('SELECT week_off_days FROM self_attendance_week_off')).rows[0].week_off_days,[0]);
  assert.equal((await db.query('SELECT COUNT(*)::int n FROM self_attendance_leave_requests')).rows[0].n,2);
  const workflow=load('utils/selfAttendanceLeaveWorkflow.js',{'./leaveHierarchy':{}});const day=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'});
  const balance=await workflow.balances(pool,person,day);assert.equal(balance.find(b=>b.leave_type==='CASUAL').remaining,4,'new quota uses existing approved/pending balance');
  const beforeMetadata=(await db.query('SELECT created_at,created_by,updated_at FROM self_attendance_leave_allocations ORDER BY leave_type')).rows;
  await request(app,endpoint,{method:'PUT',body:{allocations:next,replace_allocations:true,expected_allocations:next}});
  assert.deepEqual((await db.query('SELECT created_at,created_by,updated_at FROM self_attendance_leave_allocations ORDER BY leave_type')).rows,beforeMetadata,'no-op save preserves allocation metadata');
  assert.equal((await request(app,endpoint+'/logs')).data.data.length,1,'no-op does not invent a change');
  const removed=await request(app,endpoint,{method:'PUT',body:{allocations:next.slice(1),replace_allocations:true,expected_allocations:next}});assert.equal(removed.code,200);assert.equal(removed.data.data.allocations.length,1,'removed quota is actually removed');
  assert.equal((await request(app,endpoint+'/logs')).data.data.length,2);
  await db.exec(`CREATE FUNCTION reject_test_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit unavailable'; END $$;
   CREATE TRIGGER reject_test_audit BEFORE INSERT ON self_attendance_leave_allocation_logs FOR EACH ROW EXECUTE FUNCTION reject_test_audit();`);
  assert.equal((await request(app,endpoint,{method:'PUT',body:{allocations:[{...next[1],allocated_count:12}],replace_allocations:true,expected_allocations:next.slice(1)}})).code,500);
  assert.equal((await db.query('SELECT allocated_count FROM self_attendance_leave_allocations')).rows[0].allocated_count,10,'failed audit rolls back quota changes');
  await db.exec('CREATE TABLE permissions(id SERIAL PRIMARY KEY,module TEXT,action TEXT)');
  const migration=fs.readFileSync(path.join(__dirname,'../db/migrations/20261202_leave_allocation_permissions.sql'),'utf8');await db.exec(migration);await db.exec(migration);
  assert.equal((await db.query('SELECT COUNT(*)::int n FROM permissions')).rows[0].n,2,'permission catalog migration is idempotent');
  assert.equal(Object.keys((await db.query("SELECT permissions->'modules' m FROM users WHERE user_id=4")).rows[0].m).length,0,'catalog does not grant existing custom accounts access');
  assert.equal((await request(app,endpoint.replace(person,'not-a-uuid'))).code,400);
 }finally{await db.close();}
});
