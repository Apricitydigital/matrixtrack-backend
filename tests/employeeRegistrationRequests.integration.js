const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');
const service=require('../utils/employeeRegistrationRequests');
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
async function fixture(run){const db=new PGlite();try{
 await db.exec(`CREATE TABLE users(user_id INT PRIMARY KEY,name TEXT);INSERT INTO users VALUES(1,'Reviewer');
 CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT);INSERT INTO cities VALUES(1,'City A'),(2,'City B');
 CREATE TABLE zones(zone_id INT PRIMARY KEY,zone_name TEXT,city_id INT);INSERT INTO zones VALUES(1,'Zone A',1),(2,'Zone B',2);
 CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
 CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT);INSERT INTO wards VALUES(10,'Site A',1,NULL),(20,'Site B',2,NULL);
 CREATE TABLE department(department_id INT PRIMARY KEY,department_name TEXT);INSERT INTO department VALUES(1,'Operations'),(2,'Other');
 CREATE TABLE designation(designation_id INT PRIMARY KEY,department_id INT,designation_name TEXT);INSERT INTO designation VALUES(1,1,'Project Head / Site Head'),(2,1,'Worker'),(3,1,'HO Coordinator');
 CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,emp_code TEXT,mobile TEXT,is_active BOOLEAN DEFAULT TRUE,request_id UUID);
 CREATE TABLE self_attendance_designation_assignments(self_attendance_id UUID,designation_id INT);
 CREATE TABLE self_attendance_site_access(self_attendance_id UUID,kothi_id INT);
 CREATE TABLE self_punch_requests(emp_code TEXT,mobile TEXT,status TEXT,uan TEXT,id UUID);
 CREATE TABLE permissions(id SERIAL PRIMARY KEY,module TEXT,action TEXT);
 CREATE TABLE employee(emp_id SERIAL PRIMARY KEY,name TEXT,emp_code TEXT UNIQUE,aadhar_no TEXT,phone TEXT,no_personal_phone BOOLEAN,ward_id INT,designation_id INT,aadhar_url TEXT,face_embedding TEXT,self_attendance_enabled BOOLEAN DEFAULT FALSE);
 `);
 const migration=fs.readFileSync('db/migrations/20261208_employee_registration_requests.sql','utf8');await db.exec(migration);await db.exec(migration);
 for(let n=1;n<=3;n++){await db.query('INSERT INTO self_attendance_employees(id,full_name,emp_code) VALUES($1,$2,$3)',[id(n),'Head '+n,'PH'+n]);await db.query('INSERT INTO self_attendance_designation_assignments VALUES($1,$2)',[id(n),n===2?3:1]);await db.query('INSERT INTO self_attendance_site_access VALUES($1,$2)',[id(n),n===3?20:10]);}
 const query=(sql,params)=>sql.includes('pg_advisory_')?Promise.resolve({rows:[]}):db.query(sql,params);
 const client={query};const transaction=async(fn)=>{await query('BEGIN');try{await service.lockIdentity(client);const result=await fn(client);await query('COMMIT');return result;}catch(e){await query('ROLLBACK');throw e;}};
 const row=n=>service.validate({uan:String(100000000000+n),name:'Worker '+n,emp_code:'E'+n,aadhar_no:String(123456789000+n),phone:String(9000000000+n),city_id:1,zone_id:1,ward_id:10,department_id:1,designation_id:2,request_key:id(100+n)});
 const doc={key:'aadhar/registration-requests/test.pdf',mime:'application/pdf',name:'Aadhar.pdf'};
 const submit=async(n,actor=id(1),extra={})=>transaction(c=>service.submit(c,actor,{...row(n),...extra},doc));
 await run({db,client,transaction,row,submit,doc});
}finally{await db.close();}}
const all={cities:null,zones:null,sites:null},own={cities:[1],zones:[1],sites:[10]};
test('migration idempotence, pending/rejected isolation, scoped approval and face registration prerequisite',()=>fixture(async({db,submit,transaction})=>{
 assert.equal((await db.query('SELECT * FROM permissions')).rows.length,2);
 const pending=await submit(1);assert.equal(pending.status,'pending');assert.equal((await db.query('SELECT * FROM employee')).rows.length,0);
 await assert.rejects(transaction(c=>service.review(c,pending.id,1,{...own,sites:[20]},'approve','')),e=>e.status===403);
 assert.equal((await db.query('SELECT * FROM employee')).rows.length,0);
 const approved=await transaction(c=>service.review(c,pending.id,1,own,'approve','Verified Aadhar'));
 const employee=(await db.query('SELECT * FROM employee')).rows[0];assert.equal(approved.employee_id,employee.emp_id);assert.equal(employee.uan,'100000000001');assert.equal(employee.emp_code,'E1');assert.equal(employee.aadhar_no,'123456789001');assert.equal(employee.face_embedding,null);assert.equal(employee.self_attendance_enabled,false);assert.match(employee.aadhar_url,/aadhar\/registration-requests\/test.pdf$/);
 await assert.rejects(transaction(c=>service.review(c,pending.id,1,all,'approve','')),e=>e.status===409);
 assert.equal((await db.query('SELECT * FROM employee')).rows.length,1);
 const rejected=await submit(2);await transaction(c=>service.review(c,rejected.id,1,own,'reject','Document does not match'));
 assert.equal((await db.query('SELECT * FROM employee')).rows.length,1);
 const retry=await submit(2,id(1),{request_key:id(999)});assert.notEqual(retry.id,rejected.id); // Rejected identity can be submitted with a fresh reference.
}));
test('only active Project Head can submit, including rechecking assigned site, geography and department',()=>fixture(async({db,submit})=>{
 await assert.rejects(submit(1,id(2)),e=>e.status===403);
 await assert.rejects(submit(1,id(3)),e=>e.status===403);
 await assert.rejects(submit(1,id(1),{city_id:2}),e=>e.status===400);
 await assert.rejects(submit(1,id(1),{department_id:2}),e=>e.status===400);
 await db.query('UPDATE self_attendance_employees SET is_active=FALSE WHERE id=$1',[id(1)]);
 await assert.rejects(submit(1),e=>e.status===403);
}));
test('returned request accepts corrected UAN and reaches admin',()=>fixture(async({db,client,submit,transaction})=>{
 const pending=await submit(1,id(1),{uan:null,no_uan:true});
 await service.returnForCorrection(client,id(2),pending.id,'Check the number');
 await assert.rejects(service.verify(client,id(2),pending.id),e=>e.status===409);
 await assert.rejects(transaction(c=>service.correct(c,id(1),pending.id,{uan:'123'})),e=>e.status===400);
 const uan='001122334455';
 await transaction(c=>service.correct(c,id(1),pending.id,{uan}));
 await assert.rejects(transaction(c=>service.correct(c,id(1),pending.id,{uan})),e=>e.status===409);
 await transaction(c=>service.review(c,pending.id,1,own,'approve',''));
 assert.equal((await db.query('SELECT uan FROM employee')).rows[0].uan,uan);
 await assert.rejects(submit(2,id(1),{uan}),e=>e.status===409);
}));
test('UAN is unique across pending and approved identities including late conflicts',()=>fixture(async({db,submit,transaction})=>{
 const first=await submit(1);
 await assert.rejects(submit(2,id(1),{uan:first.uan}),e=>e.status===409);
 await db.query("INSERT INTO employee(name,emp_code,uan) VALUES('Late','LATE',$1)",[first.uan]);
 await assert.rejects(transaction(c=>service.review(c,first.id,1,all,'approve','')),e=>e.status===409);
 await assert.rejects(db.query("INSERT INTO employee(name,emp_code,uan) VALUES('Other','OTHER',$1)",[first.uan]),e=>e.code==='23505');
 assert.equal((await db.query('SELECT status FROM employee_registration_requests')).rows[0].status,'pending');
}));
test('a professional request reserves its UAN until it is rejected',()=>fixture(async({db,submit})=>{
 const uan='001122334455';
 await db.query("INSERT INTO self_punch_requests(emp_code,status,uan,id) VALUES('PRO','approved',$1,$2)",[uan,id(1)]);
 await assert.rejects(submit(1,id(1),{uan}),e=>e.status===409&&/^UAN/.test(e.message));
 await db.query("UPDATE self_punch_requests SET status='rejected'");
 assert.equal((await submit(1,id(1),{uan})).uan,uan);
}));
test('duplicate identity, retry idempotency, competing approval and rejection reason',()=>fixture(async({db,submit,transaction,row})=>{
 const first=await submit(1);const replay=await submit(1);assert.equal(first.id,replay.id);assert.equal(replay.replayed,true);
 await assert.rejects(submit(1,id(1),{name:'Changed'}),e=>e.status===409);
 for(const field of ['emp_code','phone','aadhar_no'])await assert.rejects(submit(2,id(1),{[field]:row(1)[field]}),e=>e.status===409);
 await assert.rejects(transaction(c=>service.review(c,first.id,1,all,'reject','')),e=>e.status===400);
 await db.query("INSERT INTO employee(name,emp_code) VALUES('Created elsewhere','E1')");
 await assert.rejects(transaction(c=>service.review(c,first.id,1,all,'approve','')),e=>e.status===409);
 assert.equal((await db.query('SELECT status FROM employee_registration_requests')).rows[0].status,'pending');
 await transaction(c=>service.review(c,first.id,1,all,'reject','Duplicate employee'));
 await db.query("INSERT INTO self_punch_requests VALUES('E2',NULL,'pending')");
 await assert.rejects(submit(2),e=>e.status===409);
}));
test('required fields, leading zero identity, no personal phone and review scope cannot widen',()=>fixture(async({row,submit,transaction,db})=>{
 const input=row(1);for(const field of ['aadhar_no','phone','uan'])assert.throws(()=>service.validate({...input,[field]:'12'}));
 assert.throws(()=>service.validate({...input,no_personal_phone:true}));
 const pending=await submit(1,id(1),{phone:null,no_personal_phone:true,aadhar_no:'012345678901'});
 await assert.rejects(transaction(c=>service.review(c,pending.id,1,{...own,cities:[]},'approve','')),e=>e.status===403);
 await assert.rejects(transaction(c=>service.review(c,pending.id,1,{...own,zones:[]},'approve','')),e=>e.status===403);
 await transaction(c=>service.review(c,pending.id,1,own,'approve',''));
 const worker=(await db.query('SELECT * FROM employee')).rows[0];assert.equal(worker.phone,null);assert.equal(worker.no_personal_phone,true);assert.equal(worker.aadhar_no,'012345678901');
}));

test('HTTP upload, scoped queue/document access, RBAC and approval work together without live services',()=>fixture(async({db,client,row})=>{
 await db.exec(`ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'admin',ADD COLUMN permissions JSONB,ADD COLUMN is_deleted BOOLEAN DEFAULT FALSE;
 UPDATE users SET permissions='{"role_type":"super_admin"}' WHERE user_id=1;
 INSERT INTO users(user_id,name,permissions) VALUES(2,'Reader','{"role_type":"custom","modules":{"employee_registration_requests":"view"}}'),(3,'No access','{"role_type":"custom","modules":{}}');`);
 const express=require('express'),cloud=[];let signed=0;
 const pool={query:client.query,connect:async()=>({...client,release(){}})};
 const perms={exports:{}};vm.runInNewContext(fs.readFileSync('middleware/permissionMiddleware.js','utf8'),{module:perms,require:n=>n==='../config/db'?pool:{fetchUserCityAccess:async()=>({all:true}),invalidateCityAccessCache(){}},console});
 const auth=(req,res,next)=>{if(!req.get('x-user'))return res.status(401).json({error:'Sign in'});req.user={user_id:Number(req.get('x-user')),role:'admin'};next();};
 const self=(req,res,next)=>{if(!req.get('x-actor'))return res.status(401).json({error:'Sign in'});req.self_attendance={self_attendance_id:req.get('x-actor')};next();};
 const zone=(req,res,next)=>{req.zoneScope={all:false,ids:[1]};next();};
 const site=(req,res,next)=>{req.kothiScope={all:false,ids:req.get('x-outside')?[20]:[10]};next();};
 class Command{constructor(input){this.input=input;}}
 const deps={'../config/db':pool,'../utils/employeeRegistrationRequests':service,'../config/awsConfig':{s3:{send:async command=>cloud.push(command.input)},PutObjectCommand:Command,DeleteObjectCommand:Command,GetObjectCommand:Command},'@aws-sdk/s3-request-presigner':{getSignedUrl:async()=>{signed++;return 'https://signed.test/doc';}},'../middleware/permissionMiddleware':perms.exports,'../middleware/cityScope':{attachCityScope:(req,res,next)=>{req.cityScope={all:true};next();}},'../middleware/zoneScope':{attachZoneScope:zone},'../middleware/kothiScope':{attachKothiScope:site},'../middleware/authMiddleware':auth,'../middleware/selfAttendanceAuth':self};
 const module={exports:{}};vm.runInNewContext(fs.readFileSync('routes/employeeRegistrationRequestRoutes.js','utf8'),{module,Buffer,process:{env:{AWS_S3_BUCKET:'isolated-test'}},console,require:n=>n in deps?deps[n]:require(n)});
 const app=express();app.use(express.json());app.use('/mobile',module.exports.app);app.use('/web',module.exports.admin);
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base='http://127.0.0.1:'+server.address().port;
 const req=async(url,headers={},body)=>{const response=await fetch(base+url,{headers,method:body?'POST':'GET',body:body instanceof FormData?body:body?JSON.stringify(body):undefined});return {status:response.status,body:await response.json()};};
 const head={'x-actor':id(1)},admin={'x-user':'1'},json={...admin,'Content-Type':'application/json'};
 const form=(bytes='%PDF-1.4 test document')=>{const data=new FormData();for(const [key,value] of Object.entries(row(1)))data.append(key,String(value));data.append('document',new Blob([bytes],{type:'application/pdf'}),'Aadhar.pdf');return data;};
 try{
  assert.equal((await req('/mobile/options')).status,401);
  assert.equal((await req('/mobile/options',{'x-actor':id(2)})).status,403);
  const options=await req('/mobile/options',head);assert.equal(options.body.sites.length,1);assert.equal(options.body.sites[0].ward_id,10);
  assert.equal((await req('/mobile',head,form('invalid'))).status,400);assert.equal(cloud.length,0);
  const created=await req('/mobile',head,form());assert.equal(created.status,201);assert.equal(created.body.data.aadhar_key,undefined);const request=created.body.data;
  assert.equal((await db.query('SELECT * FROM employee')).rows.length,0);
  assert.equal((await req('/mobile',head,form())).status,200);assert.equal(cloud.length,1);
  assert.equal((await req('/web',{'x-user':'3'})).status,403);
  assert.equal((await req('/web',{...admin,'x-outside':'true'})).body.total,0);
  assert.equal((await req(`/web/${request.id}/document`,{...admin,'x-outside':'true'})).status,403);assert.equal(signed,0);
  const preview=await req(`/web/${request.id}/document`,{'x-user':'2'});assert.equal(preview.body.mime,'application/pdf');assert.equal(signed,1);
  const queue=await req('/web',admin);assert.equal(queue.body.total,1);assert.equal(queue.body.data[0].aadhar_key,undefined);
  assert.equal((await req(`/web/${request.id}/review`,{'x-user':'2','Content-Type':'application/json'},{decision:'approve'})).status,403);
  assert.equal((await req(`/web/${request.id}/review`,{...json,'x-outside':'true'},{decision:'approve'})).status,403);
  const legacy=form();
  legacy.delete('uan');legacy.delete('no_uan');
  legacy.set('request_key',id(988));legacy.set('emp_code','OLD');
  legacy.set('phone','9876543211');legacy.set('aadhar_no','123456789098');
  assert.equal(options.body.uan_version,2);
  assert.equal((await req('/mobile/v2',head,legacy)).status,400);
  const old=await req('/mobile',head,legacy);
  assert.equal(old.status,201);
  assert.equal(old.body.data.uan,null);
  assert.equal((await req('/web/'+old.body.data.id+'/review',json,{decision:'reject',note:'Legacy test'})).status,200);
  const missing=form();
  missing.set('uan','');missing.set('no_uan','true');missing.set('request_key',id(989));
  missing.set('emp_code','E99');missing.set('phone','9876543210');missing.set('aadhar_no','123456789099');
  await db.query('UPDATE self_attendance_employees SET is_active=false WHERE id=$1',[id(2)]);
  const uploads=cloud.length;
  assert.equal((await req('/mobile/v2',head,missing)).status,409);
  assert.equal(cloud.length,uploads);
  await db.query('UPDATE self_attendance_employees SET is_active=true WHERE id=$1',[id(2)]);
  const submitted=await req('/mobile/v2',head,missing);
  assert.equal(submitted.status,201);
  const pendingId=submitted.body.data.id;
  assert.equal((await req('/web?status=all',admin)).body.total,2);
  assert.equal((await req('/web/'+pendingId+'/document',admin)).status,404);
  assert.equal((await req('/web/'+pendingId+'/review',json,{decision:'approve'})).status,409);
  const ho={'x-actor':id(2),'Content-Type':'application/json'};
  const sendBack='/mobile/ho/'+pendingId+'/return';
  const fix='/mobile/'+pendingId+'/correct';
  const ph={...head,'Content-Type':'application/json'};
  assert.equal((await req(sendBack,ho,{reason:' '})).status,400);
  assert.equal((await req(sendBack,ho,{reason:'Check UAN'})).status,200);
  assert.equal((await req('/mobile/ho',ho)).body.data.length,0);
  assert.equal((await req('/web',admin)).body.total,1);
  assert.equal((await req(fix,{...ph,'x-actor':id(3)},{uan:'000000000001'})).status,409);
  assert.equal((await req(fix,ph,{uan:request.uan})).status,409);
  assert.equal((await req(fix,ph,{uan:'',no_uan:true})).status,200);
  const verify='/mobile/ho/'+pendingId+'/verify';
  assert.equal((await req('/mobile/ho',head)).status,403);
  assert.equal((await req(verify,head,{})).status,409);
  assert.equal((await req('/mobile/ho',ho)).body.data[0].id,pendingId);
  await db.query('UPDATE self_attendance_site_access SET kothi_id=20 WHERE self_attendance_id=$1',[id(2)]);
  assert.equal((await req(verify,ho,{})).status,409);
  await db.query('UPDATE self_attendance_site_access SET kothi_id=10 WHERE self_attendance_id=$1',[id(2)]);
  assert.equal((await req(verify,ho,{})).status,200);
  assert.equal((await req(verify,ho,{})).status,409);
  assert.equal((await req('/mobile/ho',ho)).body.data.length,0);
  assert.equal((await req('/web',admin)).body.total,2);
  assert.equal((await req('/web/'+pendingId+'/review',json,{decision:'approve'})).status,200);
  const approval=await req(`/web/${request.id}/review`,json,{decision:'approve',note:'Verified'});assert.equal(approval.status,200);assert.equal(approval.body.data.status,'approved');
  assert.equal((await req(`/web/${request.id}/review`,json,{decision:'approve'})).status,409);
  assert.equal((await db.query('SELECT face_embedding FROM employee')).rows[0].face_embedding,null);
 }finally{await new Promise(r=>server.close(r));}
}));
test('last reviewer removal rolls back, inactive reviewer allows correction and replacement restores queue',()=>fixture(async({db,client,submit,transaction})=>{
 const request=await submit(1,id(1),{uan:null,no_uan:true});
 const remove=()=>transaction(async c=>{
  const sites=await service.reviewerSites(c,id(2));
  await c.query('DELETE FROM self_attendance_site_access WHERE self_attendance_id=$1',[id(2)]);
  await service.checkCoverage(c,id(2),sites);
 });
 await assert.rejects(remove(),e=>e.status===409);
 assert.equal((await service.verificationQueue(client,id(2))).length,1);
 await service.returnForCorrection(client,id(2),request.id,'Check records');
 await assert.rejects(remove(),e=>e.status===409);
 await db.query('UPDATE self_attendance_employees SET is_active=false WHERE id=$1',[id(2)]);
 const returned=(await service.myRequests(client,id(1)))[0];
 assert.equal(returned.missing_reviewer,true);
 assert.match(returned.correction_reason,/Check records/);
 await db.query('UPDATE self_attendance_employees SET is_active=true WHERE id=$1',[id(2)]);
 await transaction(c=>service.correct(c,id(1),request.id,{uan:'',no_uan:true}));
 await db.query('UPDATE self_attendance_employees SET is_active=false WHERE id=$1',[id(2)]);
 assert.equal((await service.myRequests(client,id(1)))[0].missing_reviewer,true);
 await assert.rejects(transaction(c=>service.correct(c,id(1),request.id,{uan:'',no_uan:true})),e=>e.status===409);
 await db.query('INSERT INTO self_attendance_designation_assignments VALUES($1,3)',[id(3)]);
 await db.query('INSERT INTO self_attendance_site_access VALUES($1,10)',[id(3)]);
 await db.query('UPDATE self_attendance_employees SET is_active=true WHERE id=$1',[id(2)]);
 await remove();
 assert.equal((await service.myRequests(client,id(1)))[0].correction_reason,null);
 assert.equal((await service.verificationQueue(client,id(3)))[0].id,request.id);
 await db.query('UPDATE self_attendance_employees SET is_active=false WHERE id=$1',[id(3)]);
 await transaction(c=>service.correct(c,id(1),request.id,{uan:'001122334455'}));
 assert.equal((await service.myRequests(client,id(1)))[0].uan,'001122334455');
}));
test('an older correction remains accessible beyond 500 recent requests',()=>fixture(async({db,client,submit})=>{
 const pending=await submit(1,id(1),{uan:null,no_uan:true});
 await service.returnForCorrection(client,id(2),pending.id,'Confirm details');
 await db.query(`INSERT INTO employee_registration_requests
 (submitted_by,request_key,name,emp_code,aadhar_no,no_personal_phone,ward_id,designation_id,aadhar_key,aadhar_mime,aadhar_filename)
 SELECT $1,gen_random_uuid(),'Worker','W'||n,(100000000000+n)::text,true,10,2,'key','application/pdf','file'
 FROM generate_series(1,500) n`,[id(1)]);
 assert.ok((await service.myRequests(client,id(1))).some(r=>r.id===pending.id));
}));
