const {test}=require('node:test'),assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
const {standaloneSelfAttendance}=require('../utils/employeeMasterDirectory');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const employeeList=(query,standalone)=>{
 let handler;const noop=()=>{};
 const router={get(route,...handlers){if(route==='/')handler=handlers.at(-1);},post:noop,put:noop,delete:noop};
 const deps={
  express:{Router:()=>router},'../config/db':{query},
  multer:()=>({single:()=>noop}),'multer-s3':()=>({}),'../config/awsConfig':{},
  '../utils/faceImage':{buildPublicFaceUrl:()=>null},'../utils/backblaze':{isBackblazeUrl:()=>false},
  '../middleware/authMiddleware':noop,'../middleware/permissionMiddleware':{authorize:()=>noop},
  '../controllers/employeeBulkImportController':{},'../controllers/employeeUanController':{},
  '../middleware/cityScope':{attachCityScope:noop,requireCityScope:()=>noop,buildCityFilterClause:()=>({clause:'',params:[]})},
  '../middleware/kothiScope':{attachKothiScope:noop,buildKothiFilterClause:()=>({clause:'',params:[]})},
  '../utils/employeeMasterDirectory':{standaloneSelfAttendance:standalone},
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../routes/employeeRoutes.js'),'utf8'),{require:key=>Object.hasOwn(deps,key)?deps[key]:require(key),module:{exports:{}},process:{env:{}},console});
 return async(query,cityScope,kothiScope)=>{const res={status(){return this;},json(body){this.body=body;}};await handler({query,cityScope,kothiScope},res);return res.body;};
};

test('Employee Master includes Jay and standalone active Self Attendance within city/site scope without duplicating existing identities',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE TABLE cities(city_id INT,city_name TEXT);CREATE TABLE zones(zone_id INT,city_id INT,zone_name TEXT);CREATE TABLE wards(ward_id INT,zone_id INT,ward_name TEXT);
   CREATE TABLE department(department_id INT,department_name TEXT);CREATE TABLE designation(designation_id INT,department_id INT,designation_name TEXT);
   CREATE TABLE employee(emp_id INT,name TEXT,emp_code TEXT,phone TEXT,ward_id INT,designation_id INT,face_embedding TEXT,aadhar_no TEXT,aadhar_url TEXT,self_attendance_enabled BOOLEAN,uan TEXT);
   CREATE TABLE self_punch_requests(id TEXT,emp_code TEXT,mobile TEXT,status TEXT,uan TEXT);
   CREATE TABLE self_attendance_employees(id TEXT,request_id TEXT,full_name TEXT,emp_code TEXT,mobile TEXT,kothi_id INT,city_id INT,zone_id INT,is_active BOOLEAN,selfie_url TEXT,aadhar_doc_url TEXT,designation_id INT);
   INSERT INTO cities VALUES(1,'Indore'),(2,'Pune');INSERT INTO zones VALUES(1,1,'Human Matrix'),(2,2,'Zone 2');INSERT INTO wards VALUES(1010,1,'Head Office-HMS'),(163,2,'Pune site');
   INSERT INTO department VALUES(1,'Self Attendance');INSERT INTO designation VALUES(74,1,'Self Attendance');
   INSERT INTO self_attendance_employees VALUES
    ('jay','jay-request','Jay Vishwakarma','MP06110','8962261311',1010,1,1,TRUE,'private-photo','private-document',74),
    ('linked','linked','Linked Worker','MP09','9000000001',1010,1,1,TRUE,NULL,NULL,74),
    ('shared','shared','Different Worker','MP09','9000000002',1010,1,1,TRUE,NULL,NULL,74),
    ('outside','outside','Outside','P1','9000000003',163,2,2,TRUE,NULL,NULL,74),
    ('inactive','inactive','Inactive','I1','9000000004',1010,1,1,FALSE,NULL,NULL,74);
   INSERT INTO employee VALUES(1,'Linked Worker','MP09','9000000001',1010);
   INSERT INTO self_punch_requests VALUES('jay-request');
  `);
  const all={all:true,ids:[]};
  const master=(await db.query('SELECT * FROM employee')).rows;
  const list=(city,site)=>standaloneSelfAttendance(db,city,site,master);
  const rows=await list(all,all);
  assert.deepEqual(rows.map(p=>p.self_attendance_id).sort(),['jay','outside','shared']);
  const jay=rows.find(p=>p.self_attendance_id==='jay');
  assert.equal(jay.emp_id,'self:jay');assert.equal(jay.request_id,'jay-request');assert.equal(jay.city,'Indore');assert.equal(jay.ward,'Head Office-HMS');assert.equal(jay.attendance_mode,'professional');
  assert.equal(jay.face_registered,true);assert.equal(jay.has_document,true);assert.equal(jay.aadhar_no,null);assert.ok(!JSON.stringify(jay).includes('private-'),'directory does not expose private media references');
  assert.equal(rows.find(p=>p.self_attendance_id==='shared').request_id,null,'missing registration does not create a broken profile link');
  assert.deepEqual((await list({all:false,ids:[1]},all)).map(p=>p.self_attendance_id).sort(),['jay','shared']);
  assert.deepEqual((await list(all,{all:false,ids:[163]})).map(p=>p.self_attendance_id),['outside']);
  assert.equal((await list({all:false,ids:[]},all)).length,0);
  assert.equal((await list(all,{all:false,ids:[]})).length,0);
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM employee')).rows[0].n,1,'listing never creates a regular employee copy');
  await db.exec("UPDATE employee SET uan='001122334455';UPDATE self_punch_requests SET uan='001122334466'");
  const directory=await employeeList((sql,params)=>db.query(sql,params),standaloneSelfAttendance)({include_self_attendance:'true'},all,all);
  assert.deepEqual(Object.fromEntries(directory.map(p=>[p.name,p.uan])),{'Linked Worker':'001122334455','Jay Vishwakarma':'001122334466','Different Worker':null,Outside:null});
  await db.exec("UPDATE employee SET uan=NULL;INSERT INTO self_punch_requests(id,uan) VALUES('linked','001122334477')");
  const fallback=await employeeList((sql,params)=>db.query(sql,params),standaloneSelfAttendance)({include_self_attendance:'true'},all,all);
  assert.equal(fallback.find(p=>p.name==='Linked Worker').uan,'001122334477','a UAN given only on the registration request is still shown');
 }finally{await db.close();}
});

test('existing employee clients keep numeric IDs; the directory opt-in forwards both access scopes',async()=>{
 const calls=[];
 const regular={emp_id:12,ward_id:1010,name:'Existing Worker',emp_code:'M12'};
 const source={emp_id:'self:jay',name:'Jay Vishwakarma',record_source:'self_attendance'};
 const list=employeeList(async()=>({rows:[regular]}),async(...args)=>{calls.push(args);return [source];});
 const cityScope={all:false,ids:[1]},kothiScope={all:false,ids:[1010]};
 const run=query=>list(query,cityScope,kothiScope);
 const legacy=await run({});assert.equal(legacy.length,1);assert.equal(typeof legacy[0].emp_id,'number');assert.equal(calls.length,0);
 const directory=await run({include_self_attendance:'true'});assert.equal(directory.length,2);assert.equal(directory[1].emp_id,'self:jay');
 assert.equal(calls[0][1],cityScope);assert.equal(calls[0][2],kothiScope);assert.equal(calls[0][3][0],regular);
});
