// Exercises the real controllers and SQL in isolated PostgreSQL. No live services.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { PGlite } = require('@electric-sql/pglite');
async function main() {
  const db = new PGlite();
  const pushed=[];const pushStub=async(rows,regular=false)=>{pushed.push(...rows.map(row=>({...row,delivery_regular:regular})));};
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
  const client = { release() {}, query: (sql, params) => db.query(sql, params) };
  const pool = { query: client.query, connect: async () => client };
  const load = (file, deps) => {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,file),'utf8'), { module, require: name => {
      if (!(name in deps)) throw Error(`Unexpected dependency ${name}`); return deps[name];
    }, console, process, __dirname: path.join(__dirname,'../utils') });
    return module.exports;
  };
  try {
    await db.exec(`CREATE TABLE users(user_id INT PRIMARY KEY,name TEXT);
      CREATE TABLE permissions(module TEXT,action TEXT);
      CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT);
      CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,kothi_id INT,is_active BOOLEAN DEFAULT TRUE);
      CREATE TABLE designation(designation_id INT PRIMARY KEY,designation_name TEXT);
      CREATE TABLE self_attendance_designation_assignments(self_attendance_id UUID,designation_id INT);
      CREATE TABLE self_attendance_site_access(self_attendance_id UUID,kothi_id INT);
      CREATE TABLE self_attendance_records(self_attendance_id UUID,date DATE,punch_in TIMESTAMPTZ,attempted_punch_in TIMESTAMPTZ);
      CREATE TABLE self_attendance_leave_requests(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),self_attendance_id UUID,requested_date DATE,leave_type TEXT,reason TEXT,status TEXT DEFAULT 'pending',requested_at TIMESTAMPTZ DEFAULT NOW(),reviewed_by INT,reviewed_at TIMESTAMPTZ,review_note TEXT,UNIQUE(self_attendance_id,requested_date));
      CREATE TABLE self_attendance_leave_request_logs(id UUID DEFAULT gen_random_uuid(),request_id UUID,action TEXT,actor_type TEXT,actor_self_attendance_id UUID,actor_user_id INT,note TEXT,created_at TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE self_attendance_leave_allocations(self_attendance_id UUID,leave_type TEXT,period TEXT,allocated_count INT);
      CREATE TABLE self_attendance_notifications(id UUID DEFAULT gen_random_uuid(),self_attendance_id UUID,type TEXT,title TEXT,message TEXT,metadata JSONB,created_at TIMESTAMPTZ DEFAULT NOW(),is_read BOOLEAN DEFAULT FALSE);
      CREATE FUNCTION self_attendance_is_week_off(UUID,DATE) RETURNS BOOLEAN LANGUAGE SQL AS $$ SELECT EXTRACT(DOW FROM $2)=0 $$;
      CREATE FUNCTION self_attendance_week_off_days_at(UUID,DATE) RETURNS INT[] LANGUAGE SQL AS $$ SELECT ARRAY[0] $$;
      INSERT INTO wards VALUES(1,'Assigned'),(2,'Outside');
      INSERT INTO designation VALUES(1,'Project Head / Site Head'),(2,'HO Coordinator'),(3,'Head of Department');
      INSERT INTO self_attendance_employees VALUES('${id(1)}','Employee','E1',1,TRUE),('${id(2)}','Project Head','PM',1,TRUE),('${id(3)}','HO','HO',1,TRUE),('${id(4)}','Country','CH',1,TRUE),('${id(5)}','Outside','O',2,TRUE),('${id(6)}','Dual role','D',1,TRUE);
      INSERT INTO self_attendance_designation_assignments VALUES('${id(2)}',1),('${id(3)}',2),('${id(4)}',3),('${id(5)}',1),('${id(6)}',1),('${id(6)}',2);
      INSERT INTO self_attendance_site_access VALUES('${id(2)}',1),('${id(3)}',1),('${id(4)}',1),('${id(5)}',2),('${id(6)}',1);
      INSERT INTO self_attendance_leave_allocations VALUES('${id(1)}','CASUAL','monthly',2),('${id(1)}','CASUAL','yearly',3),('${id(2)}','CASUAL','monthly',2);
    `);
    const migration = fs.readFileSync(path.join(__dirname,'../db/migrations/20261015_self_attendance_leave_workflow.sql'),'utf8');
    await db.exec(migration); await db.exec(migration);
    const expiryMigration=fs.readFileSync(path.join(__dirname,'../db/migrations/20261016_self_attendance_leave_expiry.sql'),'utf8');
    await db.exec(expiryMigration);await db.exec(expiryMigration);
    const hodMigration=fs.readFileSync(path.join(__dirname,'../db/migrations/20261016_self_attendance_hod_leave_approval.sql'),'utf8');
    await db.exec(hodMigration);await db.exec(hodMigration);
    await db.exec(fs.readFileSync(path.join(__dirname,'../db/migrations/20261202_employee_leave_hierarchy.sql'),'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname,'../db/migrations/20261231_self_attendance_half_days.sql'),'utf8'));
    const punch = load('../utils/selfAttendancePunchCutoff.js', { fs, path, '../config/db': pool });
    const hierarchy=load('../utils/leaveHierarchy.js',{'./selfAttendancePunchCutoff':punch});
    const utility = load('../utils/selfAttendanceLeaveWorkflow.js', { './leaveHierarchy': hierarchy });
    const controller = load('../controllers/selfAttendanceLeaveWorkflowController.js', {
      '../utils/leaveHierarchy':hierarchy,'../utils/selfAttendancePushService':{sendPushToSelfAttendances:pushStub},crypto:require('crypto'),
      '../config/db': pool, '../utils/selfAttendanceLeaveSchema': { ensureSelfAttendanceLeaveSchema: async () => {} },
      '../utils/selfAttendancePunchCutoff': punch, '../utils/selfAttendanceWeeklyOff': { todayIST: () => '2026-10-15' }, '../utils/selfAttendanceLeaveWorkflow': utility,
    });
    const call = async (method, actor, options = {}) => {
      const req = { self_attendance: { self_attendance_id: id(actor) }, body: {}, params: {}, query: {}, ...options };
      const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
      await controller[method](req,res); return res;
    };
    const submit = (date,actor=1,type='CASUAL') => call('requestLeave',actor,{body:{date,leave_type:type,reason:'Family work'}});
    const review = (request, actor, decision='allow') => call('review',actor,{params:{id:request},body:{decision,note:decision==='reject'?'Not available':'Verified'}});
    assert.equal((await submit('2026-10-14')).code,400);
    assert.equal((await submit('2026-02-30')).code,400);
    assert.equal((await submit('2026-10-18')).code,400,'Assigned week off must not consume leave');
    assert.equal((await submit('2026-10-16',1,'MEDICAL')).code,400,'Unallocated type is denied');
    const first = await submit('2026-10-16'); assert.equal(first.code,200); const request=first.body.data.id;
    assert.equal(first.body.data.status,'pending'); assert.equal(first.body.data.approval_stage,'pending_pm');
    assert.equal((await submit('2026-10-16')).code,409);
    const second=await submit('2026-10-17'); assert.equal(second.code,200);
    assert.equal((await submit('2026-10-19')).code,400,'Pending requests reserve quota');
    assert.equal((await review(request,3)).code,403,'HO cannot approve before PM');
    assert.equal((await review(request,4)).code,403,'Head of Department is read only');
    assert.equal((await review(request,5)).code,403,'Other site cannot review');
    assert.equal((await call('getTeamRequests',1)).body.data.length,0);
    assert.equal((await call('getTeamRequests',5)).body.data.length,0);
    const pm=await review(request,2); assert.equal(pm.code,200); assert.equal(pm.body.data.status,'pending'); assert.equal(pm.body.data.approval_stage,'pending_ho');
    assert.equal((await review(request,2)).code,403,'PM cannot approve HO stage');
    const ho=await review(request,3); assert.equal(ho.code,200); assert.equal(ho.body.data.status,'approved');
    assert.equal((await review(request,3)).code,403,'Repeated review is blocked');
    assert.equal((await submit('2026-10-16')).code,409,'Approved request cannot be overwritten');
    const personal=await call('getMyLeaveRequests',1,{query:{month:'2026-10'}});
    const approved=personal.body.data.find(r=>r.id===request);
    assert.equal(approved.pm_reviewer_name,'Project Head'); assert.equal(approved.ho_reviewer_name,'HO');
    assert.equal(approved.history.length,3); assert.equal(approved.history[1].old_values.approval_stage,'pending_pm');
    assert.equal(approved.history[1].new_values.approval_stage,'pending_ho');
    assert.equal(approved.history[2].actor_name,'HO');
    const balance=await call('getBalance',1,{query:{date:'2026-10-20'}});
    assert.equal(balance.body.data.balance[0].remaining,0);
    assert.equal(balance.body.data.balance[0].used,1); assert.equal(balance.body.data.balance[0].reserved,1);
    assert.equal((await review(second.body.data.id,2,'reject')).code,200);
    assert.equal((await submit('2026-10-17')).code,200,'Rejected request can be resubmitted with a new audit entry');
    assert.equal((await review(second.body.data.id,6)).code,200);
    assert.equal((await review(second.body.data.id,6)).code,403,'Dual role cannot review both stages');
    await db.query('UPDATE self_attendance_leave_allocations SET allocated_count=1 WHERE self_attendance_id=$1 AND period=$2',[id(1),'monthly']);
    assert.equal((await review(second.body.data.id,3)).code,400,'Quota is rechecked at final approval');
    assert.equal((await review(second.body.data.id,3,'reject')).code,200);
    const self=await submit('2026-10-20',2); assert.equal(self.code,200);
    assert.equal((await review(self.body.data.id,2)).code,403,'No self approval');
    await db.query('INSERT INTO self_attendance_leave_allocations VALUES($1,$2,$3,3)',[id(3),'CASUAL','monthly']);
    const hoSelf=await submit('2026-10-20',3);assert.equal(hoSelf.code,200);assert.equal(hoSelf.body.data.approval_stage,'pending_hod');assert.equal(hoSelf.body.data.approval_route,'hod');
    assert.equal((await review(hoSelf.body.data.id,2)).code,403,'PM cannot review HO own leave');
    assert.equal((await review(hoSelf.body.data.id,3)).code,403,'No HO self approval');
    assert.equal((await review(hoSelf.body.data.id,6)).code,403,'Another HO cannot approve HO leave');
    assert.equal((await review(hoSelf.body.data.id,5)).code,403,'Other site cannot approve');
    const hodList=(await call('getTeamRequests',4)).body.data.find(r=>r.id===hoSelf.body.data.id);assert.equal(hodList.can_review,true);
    const hodApproval=await review(hoSelf.body.data.id,4);assert.equal(hodApproval.body.data.status,'approved');assert.equal(hodApproval.body.data.hod_reviewer_id,id(4));
    const hoOwn=(await call('getMyLeaveRequests',3)).body.data.find(r=>r.id===hoSelf.body.data.id);assert.equal(hoOwn.hod_reviewer_name,'Country');assert.equal(hoOwn.history.at(-1).new_values.hod_note,'Verified');
    assert.equal((await review(hoSelf.body.data.id,4)).code,403);
    const hoRejected=await submit('2026-10-21',3);assert.equal((await review(hoRejected.body.data.id,4,'reject')).body.data.status,'rejected');
    const hoResubmitted=await submit('2026-10-21',3);assert.equal(hoResubmitted.body.data.approval_stage,'pending_hod');assert.equal(hoResubmitted.body.data.hod_reviewer_id,null);
    assert.ok((await db.query("SELECT 1 FROM self_attendance_notifications WHERE self_attendance_id=$1 AND metadata->>'stage'='pending_hod'",[id(4)])).rows.length);
    const legacyHo=(await db.query("INSERT INTO self_attendance_leave_requests(self_attendance_id,requested_date,leave_type,status,approval_stage) VALUES($1,'2090-01-01','CASUAL','pending','pending_ho') RETURNING id",[id(3)])).rows[0];
    await db.exec(hodMigration);await db.exec(hodMigration);
    const rerouted=(await db.query('SELECT * FROM self_attendance_leave_requests WHERE id=$1',[legacyHo.id])).rows[0];assert.equal(rerouted.approval_stage,'pending_hod');
    const routingLog=(await db.query('SELECT * FROM self_attendance_leave_request_logs WHERE request_id=$1',[legacyHo.id])).rows;assert.equal(routingLog.length,1);assert.equal(routingLog[0].actor_type,'system');assert.equal(routingLog[0].old_values.approval_stage,'pending_ho');
    console.log('PASS: HO leave goes directly to HOD, final approval/rejection, resubmission, audit, notifications, self and role/site isolation.');
    const november=await submit('2026-11-02'); assert.equal(november.code,200,'Monthly quota follows requested date');
    const december=await submit('2026-12-01'); assert.equal(december.code,200);
    assert.equal((await submit('2026-12-02')).code,400,'Yearly and monthly constraints both apply');
    await db.query('DELETE FROM self_attendance_designation_assignments WHERE self_attendance_id=$1',[id(2)]);
    assert.equal((await review(november.body.data.id,2)).code,403,'Designation revocation takes effect immediately');
    assert.equal((await review(november.body.data.id,6)).code,200);
    await db.query('INSERT INTO self_attendance_records(self_attendance_id,date,punch_in) VALUES($1,$2,$3)',[id(1),'2026-11-02','2026-11-02T04:00:00Z']);
    assert.equal((await review(november.body.data.id,3)).code,409,'Punch after submission prevents final leave approval');
    assert.equal((await review(november.body.data.id,3,'reject')).code,200);
    assert.equal((await call('getTeamRequests',4)).body.data.find(r=>r.id===december.body.data.id).can_review,false);
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM self_attendance_notifications WHERE self_attendance_id=$1 AND metadata->>'stage'='pending_ho'`,[id(3)])).rows[0].n>0,true);
    const expiredRequests=(await db.query(`INSERT INTO self_attendance_leave_requests(self_attendance_id,requested_date,leave_type,status,approval_stage,pm_reviewer_id,pm_note)
      VALUES($1,'2026-10-15','CASUAL','pending','pending_pm',NULL,NULL),
      ($1,'2026-10-14','CASUAL','pending','pending_ho',$2,'Original PM approval') RETURNING id`,[id(1),id(6)])).rows;
    assert.equal((await review(expiredRequests[1].id,3)).code,409,'Stale requests cannot be approved even before expiry cleanup');
    await db.query(`INSERT INTO self_attendance_leave_requests(self_attendance_id,requested_date,leave_type,status,approval_stage)
      VALUES($1,'2026-10-16','CASUAL','pending','pending_pm'),($1,'2026-10-17','CASUAL','pending','pending_pm'),
      ($1,'2026-10-13','CASUAL','approved','accepted'),($1,'2026-10-12','CASUAL','rejected','rejected')`,[id(2)]);
    const beforeReserved=(await utility.balances(pool,id(1),'2026-10-16')).find(b=>b.period==='monthly').reserved;
    assert.equal((await db.query("SELECT self_attendance_expire_pending_leaves('2026-10-16') AS n")).rows[0].n,2);
    assert.equal((await db.query("SELECT self_attendance_expire_pending_leaves('2026-10-16') AS n")).rows[0].n,0,'Expiry is idempotent');
    for(const record of expiredRequests) {
      const row=(await db.query('SELECT * FROM self_attendance_leave_requests WHERE id=$1',[record.id])).rows[0];
      assert.equal(row.status,'rejected');assert.equal(row.approval_stage,'rejected');assert.ok(row.auto_rejected_at);
      const logs=await db.query('SELECT * FROM self_attendance_leave_request_logs WHERE request_id=$1',[record.id]);
      assert.equal(logs.rows.length,1);assert.equal(logs.rows[0].actor_type,'system');
      assert.equal(logs.rows[0].old_values.status,'pending');assert.equal(logs.rows[0].new_values.status,'rejected');
      assert.match(logs.rows[0].note,/date passed/);
      assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM self_attendance_notifications WHERE metadata->>'request_id'=$1 AND metadata->>'automatic'='true'",[record.id])).rows[0].n,1);
    }
    assert.equal((await db.query('SELECT pm_note FROM self_attendance_leave_requests WHERE id=$1',[expiredRequests[1].id])).rows[0].pm_note,'Original PM approval');
    for(const [date,status] of [['2026-10-16','pending'],['2026-10-17','pending'],['2026-10-13','approved'],['2026-10-12','rejected']]) {
      const row=(await db.query('SELECT * FROM self_attendance_leave_requests WHERE self_attendance_id=$1 AND requested_date=$2',[id(2),date])).rows[0];
      assert.equal(row.status,status);assert.equal(row.auto_rejected_at,null);
    }
    assert.equal((await utility.balances(pool,id(1),'2026-10-16')).find(b=>b.period==='monthly').reserved,beforeReserved-2,'Expiry releases quota reservations');
    const pending=(await call('getTeamRequests',3,{query:{status:'pending'}})).body.data;
    const rejected=(await call('getTeamRequests',3,{query:{status:'rejected'}})).body.data;
    for(const record of expiredRequests) {assert.ok(!pending.some(r=>r.id===record.id));assert.ok(rejected.some(r=>r.id===record.id && !r.can_review));}
    console.log('PASS: past PM/HO requests expire once, current/future and approved requests are preserved, audit/notifications persist and pending lists release expired requests.');
    console.log('PASS: PM → HO order, scope, self/dual-role denial, audit snapshots, reviewer names, notifications, quota reservation and period bounds, resubmission, week-off guard and live revocation.');
    await db.exec(`INSERT INTO self_attendance_half_days(self_attendance_id,requested_date,half,at_time,reason,status,approval_stage,approval_route,approval_chain,batch_id) VALUES('${id(1)}','2027-02-10','first','14:30','Test','pending','accepted','pm_ho','{}',gen_random_uuid())`);
    const clash=await submit('2027-02-10',1,'UNPAID');assert.equal(clash.code,409);assert.match(clash.body.message,/half day/i);
    const waiting=async()=>(await call('getReviewCapabilities',2)).body.pending_count,waitingBefore=await waiting();
    await db.query('UPDATE self_attendance_half_days SET approval_chain=$1::jsonb',[JSON.stringify({steps:[{approvers:[{kind:'self_attendance',id:id(2)}]}]})]);
    assert.equal(await waiting(),waitingBefore+1,'Half days count in the approver badge');
    await db.exec('DELETE FROM self_attendance_half_days');
    // Employee hierarchy and multi-date requests use the same real controllers and SQL.
    await db.exec(`ALTER TABLE users ADD COLUMN role TEXT, ADD COLUMN permissions JSONB, ADD COLUMN is_deleted BOOLEAN DEFAULT FALSE, ADD COLUMN emp_code TEXT;
      INSERT INTO users(user_id,name,role,permissions,emp_code) VALUES(10,'Admin','admin',NULL,NULL),(11,'Reader','admin','{"modules":{"self_attendance_leave_hierarchy":"view"}}',NULL),(12,'Denied','admin','{"modules":{}}',NULL),(20,'Regular reviewer','employee',NULL,'R20');
      ALTER TABLE self_attendance_employees ADD COLUMN city_id INT DEFAULT 1, ADD COLUMN zone_id INT,ADD COLUMN ward_id INT,ADD COLUMN mobile TEXT;
      ALTER TABLE wards ADD COLUMN zone_id INT DEFAULT 1,ADD COLUMN sector_id INT;
      CREATE TABLE cities(city_id INT,city_name TEXT);INSERT INTO cities VALUES(1,'City A'),(2,'City B');
      CREATE TABLE zones(zone_id INT,city_id INT);INSERT INTO zones VALUES(1,1),(2,2);
      CREATE TABLE sectors(sector_id INT,zone_id INT);
      UPDATE self_attendance_employees SET city_id=2 WHERE id='${id(5)}';
      CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,phone TEXT,self_attendance_enabled BOOLEAN);
      INSERT INTO employee VALUES(20,'Regular reviewer','R20','9000000020',FALSE);
      CREATE TABLE self_attendance_holidays(holiday_date DATE,city_id INT,zone_id INT,ward_id INT,kothi_id INT);
      CREATE FUNCTION self_attendance_is_paid_day(person UUID,on_date DATE) RETURNS BOOLEAN LANGUAGE SQL AS $$ SELECT TRUE $$;`);
    const employeeMigration=fs.readFileSync(path.join(__dirname,'../db/migrations/20261202_employee_leave_hierarchy.sql'),'utf8');
    await db.exec(employeeMigration);await db.exec(employeeMigration);
    assert.equal((await db.query("SELECT COUNT(*)::int n FROM permissions WHERE module='self-attendance-leave-hierarchy'")).rows[0].n,2);
    await db.exec(`ALTER TABLE zones ADD COLUMN zone_name TEXT;UPDATE zones SET zone_name='Zone '||zone_id;
      ALTER TABLE self_attendance_records ADD COLUMN punch_out TIMESTAMPTZ,ADD COLUMN auto_punched_out BOOLEAN DEFAULT FALSE,ADD COLUMN out_address TEXT;
      CREATE TABLE self_attendance_records_blocks(self_attendance_id UUID PRIMARY KEY,is_blocked BOOLEAN,reason TEXT,updated_at TIMESTAMPTZ DEFAULT NOW());`);
    const blocks=load('../utils/selfAttendanceRecordsBlock.js',{fs,path,'../config/db':pool,'./selfAttendanceRecordsIdentity':require('../utils/selfAttendanceRecordsIdentity')});blocks.markAttendanceBlockSchemaReady();
    const express=require('express'),http=require('node:http'),{PassThrough}=require('node:stream');
    const permissions=load('../middleware/permissionMiddleware.js',{'../config/db':pool,'../utils/userCityAccess':{fetchUserCityAccess:async()=>({all:false,ids:[1]}),invalidateCityAccessCache(){}}});
    const router=load('../routes/selfAttendanceLeaveHierarchyRoutes.js',{'express':express,'../config/db':pool,'../middleware/authMiddleware':(req,res,next)=>{req.user={user_id:Number(req.headers['x-user']),role:'admin'};next();},'../middleware/cityScope':{attachCityScope:(req,res,next)=>{req.cityScope={all:false,ids:[1]};next();}},'../middleware/permissionMiddleware':permissions,'../utils/selfAttendanceLeaveSchema':{ensureSelfAttendanceLeaveSchema:async()=>{}},'../utils/leaveHierarchy':hierarchy,'../utils/selfAttendanceRecordsBlock':blocks,'../utils/selfAttendancePushService':{sendPushToSelfAttendances:pushStub}});
    const app=express();app.use(express.json());app.use(router);
    const admin=(url,{method='GET',body,user=10}={})=>new Promise((resolve,reject)=>{
      const req=new http.IncomingMessage(new PassThrough());req.url=url;req.method=method;const bytes=body?Buffer.from(JSON.stringify(body)):null;req.headers={'x-user':String(user),...(bytes?{'content-type':'application/json','content-length':String(bytes.length)}:{})};
      const res=new http.ServerResponse(req),chunks=[];res.write=c=>{chunks.push(Buffer.from(c));return true;};res.end=c=>{if(c)chunks.push(Buffer.from(c));resolve({code:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())});return res;};app.handle(req,res,reject);if(bytes)req.push(bytes);req.push(null);
    });
    const target='/'+id(1),selfPerson=n=>({kind:'self_attendance',id:id(n)}),regular={kind:'regular',id:'20'};
    assert.equal((await admin('/',{user:12})).code,403);
    assert.equal((await admin('/',{user:11})).code,200);
    assert.equal((await admin(target,{user:11,method:'PUT',body:{expected_updated_at:null,steps:[selfPerson(2),regular]}})).code,403);
    assert.equal((await admin('/'+id(5)+'/pending')).code,404,'scoped admin cannot inspect outside city');
    const directory=await admin('/?search=Employee');assert.equal(directory.code,200);assert.equal(directory.body.data[0].default_chain.steps[1].approvers[0].name,'Dual role');
    assert.equal((await admin('/approvers?search=R20')).body.data[0].kind,'regular','regular employees are searchable as approvers');
    for(const steps of [[selfPerson(1),regular],[regular,regular],[{kind:'regular',id:'999'},selfPerson(3)]])assert.equal((await admin(target,{method:'PUT',body:{expected_updated_at:null,steps}})).code,400);
    assert.equal((await admin(target,{method:'PUT',body:{expected_updated_at:null,steps:[regular,selfPerson(3)]}})).code,200);
    assert.equal((await admin(target,{method:'PUT',body:{expected_updated_at:null,steps:[selfPerson(2),selfPerson(3)]}})).code,409,'stale editor cannot overwrite mapping');
    // Duplicate account display must use each stored ID, never phone/name matching.
    await db.exec(`INSERT INTO zones VALUES(3,1,'Zone 3');INSERT INTO wards VALUES(3,'Third site',3,NULL);
      INSERT INTO self_attendance_employees(id,full_name,emp_code,kothi_id,is_active,city_id,zone_id,mobile) VALUES
       ('${id(11)}','Duplicate Ashu','ASHU',1,TRUE,1,1,'9000011111'),
       ('${id(12)}','Duplicate Ashu','ASHU',3,TRUE,1,3,'9000011111'),
       ('${id(13)}','Duplicate Ashu','ASHU',2,TRUE,2,2,'9000011111'),
       ('${id(14)}','Duplicate Ashu','ASHU',1,FALSE,1,1,'9000011111');
      INSERT INTO self_attendance_records(self_attendance_id,date,punch_in,punch_out,auto_punched_out) VALUES
       ('${id(11)}','2026-11-29','2026-11-29T09:00:00+05:30','2026-11-30T07:00:00+05:30',TRUE),
       ('${id(11)}','2026-11-30','2026-11-30T09:00:00+05:30','2026-11-30T17:00:00+05:30',FALSE),
       ('${id(12)}','2026-12-01','2026-12-01T10:00:00+05:30','2026-12-02T07:00:00+05:30',TRUE),
       ('${id(13)}','2026-12-02','2026-12-02T10:00:00+05:30',NULL,FALSE);
      INSERT INTO self_attendance_records(self_attendance_id,date,attempted_punch_in) VALUES('${id(14)}','2026-12-02','2026-12-02T11:00:00+05:30');
      INSERT INTO self_attendance_records_blocks VALUES('${id(12)}',TRUE,'Verified attendance lock',NOW());`);
    await db.query("INSERT INTO self_attendance_employees(id,full_name,emp_code,is_active,zone_id) VALUES($1,'Profile-only geography','GEO',TRUE,1)",[id(15)]);
    const geographyFallback=await admin('/?search=Profile-only');assert.equal(geographyFallback.body.data[0].city_id,1);assert.equal(geographyFallback.body.data[0].zone_id,1);
    assert.equal((await admin('/'+id(15)+'/history')).code,200,'directory and hierarchy detail share profile-zone city fallback');
    const storedAttendance=JSON.stringify((await db.query('SELECT * FROM self_attendance_records ORDER BY self_attendance_id,date')).rows);
    const duplicateList=await admin('/?search=Duplicate');assert.equal(duplicateList.code,200);assert.equal(duplicateList.body.data.length,3,'outside city ID is not exposed');
    const byAccount=new Map(duplicateList.body.data.map(p=>[p.id,p]));
    assert.equal(byAccount.get(id(11)).last_punch_in,'2026-11-30T03:30:00.000Z');assert.equal(byAccount.get(id(11)).last_punch_out_auto,false);
    assert.equal(byAccount.get(id(12)).last_punch_in,'2026-12-01T04:30:00.000Z');assert.equal(byAccount.get(id(12)).last_punch_out_auto,true);assert.equal(byAccount.get(id(12)).is_attendance_blocked,true);assert.equal(byAccount.get(id(12)).attendance_block_reason,'Verified attendance lock');
    assert.equal(byAccount.get(id(14)).last_punch_in,null,'failed attempts are not actual punches');assert.equal(byAccount.get(id(14)).is_active,false);
    assert.equal(duplicateList.body.filters.cities.length,1);assert.equal(duplicateList.body.filters.cities[0].id,1);
    assert.ok(duplicateList.body.filters.zones.some(z=>z.id===3));assert.ok(!duplicateList.body.filters.sites.some(w=>w.id===2));
    assert.deepEqual((await admin('/?search=Duplicate&city_id=1&zone_id=3&site_id=3')).body.data.map(p=>p.id),[id(12)]);
    assert.equal((await admin('/?search=Duplicate&city_id=2')).body.data.length,0);assert.equal((await admin('/?search=Duplicate&city_id=1&zone_id=2')).body.data.length,0);
    assert.equal((await admin('/?search=does-not-exist')).body.filters.cities.length,1,'filter choices survive an empty search');
    for(const query of ['city_id=-1','zone_id=1abc','site_id=2147483648'])assert.equal((await admin('/?'+query)).code,400);
    assert.equal(JSON.stringify((await db.query('SELECT * FROM self_attendance_records ORDER BY self_attendance_id,date')).rows),storedAttendance,'directory reads never mutate stored attendance');
    console.log('PASS: exact-account last punches, auto/manual labels, active/block state and city-scoped cascading hierarchy filters.');
    const batch=dates=>call('requestLeave',1,{body:{dates,leave_type:'UNPAID',reason:'Travel'}});
    const beforeBatch=Number((await db.query('SELECT COUNT(*) n FROM self_attendance_leave_requests')).rows[0].n);
    assert.equal((await batch(['2027-01-02','2027-01-03'])).code,400,'one week off fails whole batch');
    assert.equal(Number((await db.query('SELECT COUNT(*) n FROM self_attendance_leave_requests')).rows[0].n),beforeBatch,'failed batch saves no dates or notifications');
    assert.equal((await batch(['2027-01-04','2027-01-04'])).code,400,'duplicate payload dates rejected');
    const multi=await batch(['2027-01-04','2027-01-05','2027-01-06']);assert.equal(multi.code,200);assert.equal(multi.body.data.length,3);assert.equal(new Set(multi.body.data.map(r=>r.batch_id)).size,1);
    assert.equal((await batch(['2027-01-07','2027-01-05'])).code,409);assert.equal((await db.query("SELECT 1 FROM self_attendance_leave_requests WHERE requested_date='2027-01-07'")).rows.length,0,'later duplicate rolls back earlier batch date');
    const firstCustom=multi.body.data[0];assert.equal(firstCustom.approval_chain.steps[0].approvers[0].kind,'regular');
    const asRegular={leaveActor:{...regular,userId:20}};
    assert.equal((await call('getReviewCapabilities',null,asRegular)).body.can_view,true);
    const inbox=await call('getTeamRequests',null,asRegular);assert.equal(inbox.code,200);assert.equal(inbox.body.data.filter(r=>r.can_review).length,3,'regular reviewer has a working assigned inbox');
    assert.equal((await review(firstCustom.id,6)).code,403,'site Project Head cannot bypass custom mapping');
    const regularReview=await call('review',null,{...asRegular,params:{id:firstCustom.id},body:{decision:'allow',note:'Verified regular'}});assert.equal(regularReview.code,200);assert.equal(regularReview.body.data.approval_stage,'pending_ho');
    assert.equal(regularReview.body.data.approval_chain.steps[0].decision.actor.name,'Regular reviewer');
    assert.equal((await review(firstCustom.id,3)).body.data.status,'approved');
    assert.equal((await db.query('SELECT self_attendance_is_paid_day($1,$2) paid',[id(1),'2027-01-04'])).rows[0].paid,false,'approved Leave contributes no payable day');
    assert.equal((await db.query("SELECT actor_user_id FROM self_attendance_leave_request_logs WHERE request_id=$1 AND actor_type='employee'",[firstCustom.id])).rows[0].actor_user_id,20);
    const secondCustom=multi.body.data[1];
    assert.equal((await admin(target+'/requests/'+secondCustom.id+'/reassign',{method:'POST',body:{approver:selfPerson(3),note:'Duplicate levels'}})).code,400,'first reassignment cannot make both levels the same reviewer');
    assert.equal((await admin(target+'/requests/'+secondCustom.id+'/reassign',{method:'POST',body:{approver:selfPerson(2),note:'Alternate reviewer'}})).code,200);
    assert.equal((await call('review',null,{...asRegular,params:{id:secondCustom.id},body:{decision:'allow'}})).code,403,'reassignment revokes previous reviewer');
    assert.equal((await review(secondCustom.id,2)).code,200,'new assigned reviewer may approve independent of designation');
    assert.equal((await admin(target+'/requests/'+secondCustom.id+'/reassign',{method:'POST',body:{approver:selfPerson(2),note:'Same final reviewer'}})).code,400,'final cannot equal completed first reviewer');
    const replaced=await admin(target+'/requests/'+secondCustom.id+'/reassign',{method:'POST',body:{approver:selfPerson(4),note:'Escalate final review'}});assert.equal(replaced.code,200);assert.equal(replaced.body.data.approval_chain.steps[0].decision.actor.id,id(2),'completed approval retained');
    assert.equal((await review(secondCustom.id,3)).code,403);assert.equal((await review(secondCustom.id,4)).body.data.status,'approved');
    assert.equal((await admin(target+'/history')).body.data.filter(h=>h.action==='reassigned').length,2);
    const version=(await admin('/?search=Employee')).body.data[0].mapping_version;
    assert.equal((await admin(target,{method:'DELETE',body:{expected_updated_at:version}})).code,200);
    assert.equal((await call('getTeamRequests',null,asRegular)).body.data.some(r=>r.id===multi.body.data[2].id&&r.can_review),true,'reset applies only to new requests');
    const backToDefault=await batch(['2027-02-01']);assert.equal(backToDefault.body.data[0].approval_chain.mode,'default');
    await db.query("INSERT INTO self_attendance_leave_allocations VALUES($1,'MEDICAL','quarterly',1)",[id(1)]);
    const paidBatch=await call('requestLeave',1,{body:{dates:['2027-03-30','2027-04-01'],leave_type:'MEDICAL'}});assert.equal(paidBatch.code,200,'quotas follow each selected calendar quarter');
    assert.equal((await call('requestLeave',1,{body:{dates:['2027-07-01','2027-07-02'],leave_type:'MEDICAL'}})).code,400);
    assert.equal((await db.query("SELECT 1 FROM self_attendance_leave_requests WHERE requested_date IN ('2027-07-01','2027-07-02')")).rows.length,0,'quota exhaustion rolls back complete batch');
    // Explicit routing exercise: change an employee's hierarchy while older requests remain pending.
    const notificationRows=async request=>(await db.query("SELECT self_attendance_id::text recipient,type,metadata FROM self_attendance_notifications WHERE metadata->>'request_id'=$1",[request])).rows;
    const latestVersion=async employee=>(await db.query('SELECT updated_at::text version FROM self_attendance_leave_hierarchies WHERE self_attendance_id=$1',[employee])).rows[0]?.version??null;
    const mapTo=async(employee,steps)=>{const result=await admin('/'+employee,{method:'PUT',body:{expected_updated_at:await latestVersion(employee),steps}});assert.equal(result.code,200,JSON.stringify(result.body));};
    await mapTo(id(1),[selfPerson(2),selfPerson(4)]);
    const routed=(await batch(['2027-08-02'])).body.data[0];
    assert.deepEqual(Array.from(routed.approval_chain.steps,s=>s.approvers[0].id),[id(2),id(4)]);
    let notices=await notificationRows(routed.id);
    assert.ok(notices.some(n=>n.recipient===id(2)&&n.type==='leave-request'),'new first reviewer receives request notification');
    assert.ok(!notices.some(n=>n.recipient===id(4)),'final reviewer is not notified before first approval');
    assert.equal((await review(routed.id,4)).code,403,'final reviewer cannot skip first review');
    assert.equal((await call('getTeamRequests',null,asRegular)).body.data.find(r=>r.id===multi.body.data[2].id).can_review,true,'older pending request stays with its previous first reviewer');
    assert.equal((await review(multi.body.data[2].id,2)).code,403,'saving new hierarchy does not transfer an old pending request');
    await mapTo(id(1),[selfPerson(6),regular]);
    assert.equal((await review(routed.id,6)).code,403,'later mapping changes cannot take over the in-flight snapshot');
    assert.equal((await review(routed.id,2)).body.data.approval_stage,'pending_ho');
    notices=await notificationRows(routed.id);assert.ok(notices.some(n=>n.recipient===id(4)&&n.metadata.stage==='pending_ho'),'first approval routes notification to original snapshot final reviewer');
    assert.equal((await review(routed.id,4)).body.data.status,'approved');
    const regularFinal=(await batch(['2027-09-01'])).body.data[0];
    assert.equal((await call('getTeamRequests',null,asRegular)).body.data.find(r=>r.id===regularFinal.id).can_review,false,'assigned regular final reviewer can view but cannot review early');
    assert.ok(!pushed.some(n=>n.metadata?.request_id===regularFinal.id&&n.delivery_regular),'regular final reviewer receives no early push');
    assert.equal((await review(regularFinal.id,6)).body.data.approval_stage,'pending_ho');
    assert.ok(pushed.some(n=>n.metadata?.request_id===regularFinal.id&&n.delivery_regular&&n.self_attendance_id==='20'),'regular final reviewer push is dispatched to the mapped employee account after first approval');
    assert.equal((await call('getTeamRequests',null,asRegular)).body.data.find(r=>r.id===regularFinal.id).can_review,true);
    const regularDecision=(decision,note)=>call('review',null,{...asRegular,params:{id:regularFinal.id},body:{decision,note}});
    assert.equal((await regularDecision('reject','')).code,400,'rejection requires reason');
    assert.equal((await regularDecision('reject','Team unavailable')).body.data.status,'rejected');
    await mapTo(id(1),[selfPerson(4),selfPerson(2)]);
    const retry=(await batch(['2027-09-01'])).body.data[0];assert.equal(retry.id,regularFinal.id);
    assert.deepEqual(Array.from(retry.approval_chain.steps,s=>s.approvers[0].id),[id(4),id(2)],'rejected date resubmission uses latest mapping');
    assert.ok(retry.approval_chain.steps.every(s=>!s.decision),'resubmission clears previous decisions');
    assert.equal((await regularDecision('allow','Old final reviewer')).code,403);
    assert.equal((await review(retry.id,4)).body.data.approval_stage,'pending_ho');assert.equal((await review(retry.id,2)).body.data.status,'approved');
    await mapTo(id(3),[selfPerson(2),regular]);
    const customHo=(await submit('2027-08-04',3,'UNPAID')).body.data;
    await db.exec(hodMigration);
    assert.equal((await db.query('SELECT approval_stage FROM self_attendance_leave_requests WHERE id=$1',[customHo.id])).rows[0].approval_stage,'pending_pm','startup HOD migration preserves explicit HO employee custom mapping');
    assert.equal((await review(customHo.id,2)).body.data.approval_stage,'pending_ho');
    assert.equal((await call('review',null,{...asRegular,params:{id:customHo.id},body:{decision:'allow',note:'Final approval'}})).body.data.status,'approved','regular employee can be final approver');
    const beforeAtomic=(await db.query('SELECT (SELECT COUNT(*) FROM self_attendance_notifications) notices,(SELECT COUNT(*) FROM self_attendance_leave_request_logs) logs')).rows[0];
    assert.equal((await batch(['2027-10-01','2027-10-03'])).code,400);
    assert.deepEqual((await db.query('SELECT (SELECT COUNT(*) FROM self_attendance_notifications) notices,(SELECT COUNT(*) FROM self_attendance_leave_request_logs) logs')).rows[0],beforeAtomic,'failed batch rolls back notifications and audit too');
    console.log('PASS: changed A -> B hierarchy routes new requests to B; old pending snapshots stay pinned; first/final notification order, regular final approval, rejection/resubmission and custom HO mapping survive migration replay.');

    await mapTo(id(1),[selfPerson(2),selfPerson(3)]);
    const combined=await batch(['2027-11-01','2027-11-02','2027-11-03']);assert.equal(combined.code,200);
    const batchId=combined.body.batch_id;
    const batchNotices=()=>db.query(`SELECT * FROM self_attendance_notifications WHERE metadata->>'batch_id'=$1 AND type='leave-request'`,[batchId]);
    assert.equal((await batchNotices()).rows.filter(n=>n.self_attendance_id===id(2)).length,1,'one combined notification instead of one per date');
    assert.equal((await review(combined.body.data[0].id,2)).code,200);
    assert.equal((await review(combined.body.data[0].id,3)).body.data.status,'approved');
    assert.equal((await review(combined.body.data[1].id,2,'reject')).body.data.status,'rejected');
    const grouped=await call('getTeamRequests',2,{query:{grouped:'true',status:'pending',month:'2027-11'}});
    assert.equal(grouped.code,200);
    const complete=grouped.body.data.filter(r=>r.batch_id===batchId);
    assert.equal(complete.length,3,'pending inbox includes all authorized sibling dates');
    assert.deepEqual(Array.from(complete,r=>r.status).sort(),['approved','pending','rejected']);
    assert.equal(complete.find(r=>r.status==='pending').can_review,true);
    assert.ok(complete.filter(r=>r.status!=='pending').every(r=>!r.can_review));
    assert.equal((await call('getTeamRequests',5,{query:{grouped:'true',status:'pending'}})).body.data.some(r=>r.batch_id===batchId),false,'grouped inbox cannot expose another site');
    assert.equal((await call('getTeamRequests',null,{...asRegular,query:{grouped:'true',status:'pending'}})).body.data.some(r=>r.batch_id===batchId),false,'delegated inbox cannot expose an unrelated batch');
    console.log('PASS: combined notifications, grouped pending inbox with Approved/Pending/Rejected dates, per-date permissions and site/delegated isolation.');

    assert.equal((await submit('2027-10-04',5,'UNPAID')).code,409,'incomplete default hierarchy blocks submission instead of routing to an arbitrary reviewer');
    await db.query('UPDATE self_attendance_employees SET is_active=FALSE WHERE id=$1',[id(3)]);
    assert.equal((await call('review',null,{...asRegular,params:{id:multi.body.data[2].id},body:{decision:'allow',note:'First review'}})).body.data.approval_stage,'pending_ho');
    assert.equal((await review(multi.body.data[2].id,3)).code,403,'inactive final reviewer cannot approve an existing pending request');
    assert.equal((await admin(target,{method:'PUT',body:{expected_updated_at:await latestVersion(id(1)),steps:[regular,selfPerson(3)]}})).code,400,'inactive approver cannot be assigned');
    await db.query("UPDATE users SET permissions='{\"is_active\":false}' WHERE user_id=20");
    assert.equal((await call('getReviewCapabilities',null,asRegular)).code,403,'a disabled regular account loses inbox access with its existing token');
    console.log('PASS: unlimited unpaid Leave, atomic multi-date batches, quarterly boundaries, scoped admin grants, default/custom/regular employee hierarchy, reassignment and immutable completed approval audit.');

  } finally { await db.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
