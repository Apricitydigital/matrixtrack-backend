// Real routes, login and permission checks against an isolated PostgreSQL fixture. Never connects to the live database.
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const express=require('express'),jwt=require('jsonwebtoken');
const {PGlite}=require('@electric-sql/pglite');
process.env.JWT_SECRET='test-secret';process.env.AWS_S3_BUCKET='test-bucket';
const stub=(file,exports)=>{const filename=require.resolve(path.join('..',file));require.cache[filename]={id:filename,filename,loaded:true,exports};};
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [ADMIN,CITY_ADMIN,VIEWER,SUPERVISOR,ZONE_ADMIN]=[1,2,3,4,5];
let db;const logs=[];
const query=(sql,params)=>db.query(sql,params);
stub('config/db',{query,connect:async()=>({query,release(){}})});
stub('utils/s3Logger',{getEnvironmentScope:()=>({}),uploadAuditLog:async log=>{logs.push(log);}});

async function fixture(run){
 db=new PGlite();logs.length=0;let server;
 try{
  await db.exec(`CREATE TABLE users(user_id INT,name TEXT,email TEXT,role TEXT,permissions JSONB,is_deleted BOOLEAN DEFAULT FALSE);
   INSERT INTO users VALUES(1,'Admin','a@example.test','admin',NULL),
    (2,'City Admin','b@example.test','admin','{"modules":{"employees":"write","field_access_requests":"write"},"assigned_cities":[1],"assigned_zones":[1,2]}'),
    (3,'Viewer','c@example.test','admin','{"modules":{"employees":"view","field_access_requests":"view"}}'),
    (4,'Supervisor','d@example.test','supervisor',NULL),
    (5,'Zone Admin','e@example.test','admin','{"modules":{"employees":"write"},"assigned_zones":[1]}');
   CREATE TABLE active_sessions(token_hash TEXT,is_revoked BOOLEAN);
   CREATE TABLE permissions(id INT,module TEXT,action TEXT);CREATE TABLE role_permissions(role_id INT,permission_id INT);
   CREATE TABLE user_roles(user_id INT,role_id INT);CREATE TABLE user_permissions(user_id INT,permission_id INT,city_id INT);
   INSERT INTO permissions VALUES(1,'field-access-requests','write');INSERT INTO user_permissions VALUES(4,1,1);
   CREATE TABLE cities(city_id INT,city_name TEXT);INSERT INTO cities VALUES(1,'City A'),(2,'City B');
   CREATE TABLE zones(zone_id INT,city_id INT,zone_name TEXT);INSERT INTO zones VALUES(1,1,'Zone A'),(2,2,'Zone B');
   CREATE TABLE wards(ward_id INT,zone_id INT,ward_name TEXT);INSERT INTO wards VALUES(10,1,'Site A'),(20,2,'Site B');
   CREATE TABLE department(department_id INT,department_name TEXT);CREATE TABLE designation(designation_id INT,department_id INT,designation_name TEXT);
   CREATE TABLE employee(emp_id INT PRIMARY KEY,name TEXT,emp_code TEXT,phone TEXT,ward_id INT,uan TEXT CHECK (uan ~ '^[0-9]{12}$'));
   CREATE UNIQUE INDEX employee_unique_uan ON employee(uan) WHERE uan IS NOT NULL;
   INSERT INTO employee VALUES(1,'Anil Mehta','E1','9000000001',10,NULL),(2,'Sameer Test','E2','9000000002',10,'100000000002'),
    (3,'Other City','E3','9000000003',20,NULL),(4,'Meera Test','P4','9000000004',10,NULL);
   CREATE TABLE self_attendance_employees(id UUID,request_id UUID,full_name TEXT,emp_code TEXT,mobile TEXT,kothi_id INT,city_id INT,zone_id INT,is_active BOOLEAN);
   CREATE TABLE self_punch_requests(id UUID PRIMARY KEY,status TEXT,full_name TEXT,emp_code TEXT,city_id INT,uan TEXT CHECK (uan ~ '^[0-9]{12}$'),no_uan BOOLEAN NOT NULL DEFAULT FALSE,updated_at TIMESTAMPTZ DEFAULT '2026-12-01');
   INSERT INTO self_punch_requests VALUES('${id(4)}','approved','Meera Test','P4',1,NULL,FALSE),('${id(5)}','approved','Shares The Code','P4',1,NULL,FALSE),
    ('${id(6)}','approved','Asha Test','P6',1,NULL,TRUE),('${id(7)}','approved','Other City Pro','P7',2,NULL,FALSE),
    ('${id(8)}','pending','New Request','P8',1,'100000000008',FALSE),('${id(9)}','rejected','Refused Request','P9',1,'100000000009',FALSE),
    ('${id(11)}','approved','Merged Away','P11',1,'100000000011',FALSE),('${id(12)}','approved','Merged Away Too','P12',1,'100000000012',FALSE);
   INSERT INTO self_attendance_employees VALUES('${id(4)}','${id(4)}','Meera Test','P4','9000000004',10,1,1,TRUE),
    ('${id(5)}','${id(5)}','Shares The Code','P4','9000000005',10,1,1,TRUE),('${id(6)}','${id(6)}','Asha Test','P6','9000000006',10,1,1,TRUE),
    ('${id(7)}','${id(7)}','Other City Pro','P7','9000000007',20,2,2,TRUE);
   CREATE TABLE employee_registration_requests(id UUID,status TEXT,uan TEXT);INSERT INTO employee_registration_requests VALUES('${id(10)}','pending','100000000010');
   CREATE TABLE self_punch_request_logs(id SERIAL,request_id UUID,action TEXT,performed_by_type TEXT,performed_by_id INT,note TEXT);`);
  const app=express();app.use(express.json(),(req,_res,next)=>{req.cookies={};next();});
  app.use('/api',require('../middleware/auditLoggerMiddleware'));
  app.use('/api/employees',require('../routes/employeeRoutes'));
  app.use('/api/supervisor/self-punch',require('../routes/supervisorSelfPunchRoutes'));
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const save=async(user,address,body)=>{
   const role=user===SUPERVISOR?'supervisor':'admin';
   const response=await fetch(`http://127.0.0.1:${server.address().port}/api${address}`,{method:'PUT',body:JSON.stringify(body),
    headers:{'Content-Type':'application/json',...(user&&{Authorization:`Bearer ${jwt.sign({user_id:user,role},'test-secret')}`})}});
   return {status:response.status,body:await response.json().catch(()=>null)};
  };
  const all=async sql=>(await db.query(sql)).rows;
  await run({all,
   employee:(user,emp,uan)=>save(user,`/employees/${emp}/uan`,{uan}),
   professional:(user,n,uan)=>save(user,`/supervisor/self-punch/requests/${id(n)}/uan`,{uan}),
   uans:async()=>({employees:Object.fromEntries((await all('SELECT emp_id,uan FROM employee')).map(r=>[r.emp_id,r.uan])),
    requests:Object.fromEntries((await all('SELECT id,uan FROM self_punch_requests')).map(r=>[Number(r.id.slice(-4)),r.uan]))}),
  });
 }finally{server?.close();server?.closeAllConnections();await db.close();}
}

test('a UAN can be added, corrected and removed for a regular employee, without the number reaching the activity log',()=>fixture(async({employee,uans})=>{
 const added=await employee(CITY_ADMIN,1,' 100020003000 ');
 assert.equal(added.status,200);assert.equal(added.body.uan,'100020003000');
 assert.equal((await uans()).employees[1],'100020003000');
 assert.equal((await employee(ADMIN,1,'100020003001')).status,200);assert.equal((await uans()).employees[1],'100020003001');
 assert.equal((await employee(ADMIN,1,'')).status,200);assert.equal((await uans()).employees[1],null);
 // Entries are written after the response is sent.
 for(let i=0;i<100&&logs.length<3;i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(logs.length,3);
 assert.equal(logs[0].action.description,'Employee Management: Updated UAN - Anil Mehta (E1)');assert.equal(logs[0].actor.name,'City Admin');
 assert.doesNotMatch(JSON.stringify(logs),/10002000300/);
}));

test('saving a UAN needs a login, edit permission and access to the city or zone',()=>fixture(async({employee,professional,uans})=>{
 const before=await uans(),uan='100020003000';
 assert.equal((await employee(null,1,uan)).status,401);assert.equal((await professional(null,6,uan)).status,401);
 assert.equal((await employee(VIEWER,1,uan)).status,403);assert.equal((await professional(VIEWER,6,uan)).status,403);
 assert.equal((await employee(SUPERVISOR,1,uan)).status,403);assert.equal((await professional(SUPERVISOR,6,uan)).status,403);
 assert.equal((await employee(CITY_ADMIN,3,uan)).status,404);assert.equal((await professional(CITY_ADMIN,7,uan)).status,403);
 assert.equal((await employee(ZONE_ADMIN,3,uan)).status,404);
 assert.deepEqual(await uans(),before);
 assert.equal((await employee(ADMIN,3,uan)).status,200);assert.equal((await professional(ADMIN,7,'100020003007')).status,200);
}));

test('an incomplete UAN, or one that belongs to someone else, is refused with a clear message',()=>fixture(async({employee,professional,uans})=>{
 const before=await uans();
 for(const uan of ['10002000300','1000200030001','10002000300a',100020003000,null,undefined])
  for(const result of [await employee(ADMIN,1,uan),await professional(ADMIN,6,uan)]){assert.equal(result.status,400);assert.equal(result.body.message,'Enter a 12-digit UAN.');}
 // Another employee, a new professional request and a new regular request.
 for(const uan of ['100000000002','100000000008','100000000010']){const used=await employee(ADMIN,1,uan);assert.equal(used.status,409);assert.match(used.body.message,/already/);}
 const used=await professional(ADMIN,6,'100000000008');assert.equal(used.status,409);assert.match(used.body.message,/already/);
 assert.deepEqual(await uans(),before);
 // A refused request releases its UAN. A regular employee may be moving to self attendance.
 assert.equal((await employee(ADMIN,1,'100000000009')).status,200);assert.equal((await professional(ADMIN,6,'100000000002')).status,200);
 // A merged or removed account leaves an approved request that no list shows, so it cannot hold a UAN.
 assert.equal((await employee(ADMIN,1,'100000000011')).status,200);assert.equal((await professional(ADMIN,6,'100000000012')).status,200);
 assert.equal((await employee(ADMIN,99,'100020003000')).status,404);assert.equal((await professional(ADMIN,99,'100020003000')).status,404);
}));

test('someone with both records keeps one UAN on both; a person who only shares the code is not touched',()=>fixture(async({all,employee,professional,uans})=>{
 // Given on the request form first, then the same number is saved in Employee Master.
 assert.equal((await professional(ADMIN,4,'100020003004')).status,200);
 for(const [uan,expected] of [['100020003004','100020003004'],['100020003005','100020003005'],['',null]]){
  assert.equal((await employee(ADMIN,4,uan)).status,200);
  const {employees,requests}=await uans();assert.deepEqual([employees[4],requests[4],requests[5]],[expected,expected,null]);
 }
 assert.equal((await all('SELECT * FROM self_punch_request_logs')).length,3,'saving the same number again is not logged');
 // Both records or neither.
 const saved=await uans();await db.exec('ALTER TABLE self_punch_request_logs RENAME TO unavailable');
 assert.equal((await employee(ADMIN,4,'100020003004')).status,500);
 assert.deepEqual(await uans(),saved);
}));

test('a Self Attendance UAN is saved on the registration request and shown in its activity log once',()=>fixture(async({all,professional})=>{
 for(let i=0;i<2;i++)assert.equal((await professional(CITY_ADMIN,6,'100020003006')).status,200);
 const request=(await all(`SELECT uan,no_uan,updated_at>'2026-12-02' AS touched FROM self_punch_requests WHERE id='${id(6)}'`))[0];
 assert.deepEqual(request,{uan:'100020003006',no_uan:false,touched:true});
 const entries=await all('SELECT request_id,performed_by_type,performed_by_id,note FROM self_punch_request_logs');
 assert.deepEqual(entries,[{request_id:id(6),performed_by_type:'admin',performed_by_id:CITY_ADMIN,note:'Employee details updated: {"uan":{"before":"","after":"100020003006"}}'}]);
}));
