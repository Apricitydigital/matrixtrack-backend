const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');

test('all assigned cities cover summary, sites, charts and details without including other cities',async()=>{
 const db=new PGlite(),routes=[];const router={use(){}};
 for(const method of ['get','post'])router[method]=(url,...handlers)=>routes.push({method,url,handler:handlers.at(-1)});
 const noop=(req,res,next)=>next();
 const deps={express:{Router:()=>router},'../../config/db':{query:(sql,params)=>db.query(sql,params)},
  '../../middleware/authMiddleware':noop,'../../middleware/permissionMiddleware':{authorize:()=>noop,getPermissionCityFilter:req=>req.permissionCityIds??(req.cityScope.all?null:req.cityScope.ids)},
  '../../middleware/cityScope':{attachCityScope:noop,requireCityScope:()=>noop},'../../middleware/zoneScope':{attachZoneScope:noop},'../../middleware/kothiScope':{attachKothiScope:noop},
  '../../utils/faceImage':{buildPublicFaceUrl:()=>null},'../../utils/backblaze':{isBackblazeUrl:()=>false},
  '../../utils/selfAttendance':{ensureSelfAttendanceSupport:async()=>{}},'../../utils/userKothiAccess':{fetchUserKothiAccess:async()=>({ids:[10]})},fs:{appendFileSync(){}}};
 const errors=[];
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../routes/appRoutes/supervisorsWard.js'),'utf8'),{require:name=>{assert.ok(name in deps,name);return deps[name];},module:{exports:{}},console:{log(){},warn(){},error:(...args)=>errors.push(args.map(String).join(' '))}});
 try{
  await db.exec(`CREATE TABLE cities(city_id INT,city_name TEXT);INSERT INTO cities VALUES(1,'Indore'),(2,'Pune'),(3,'Outside');
   CREATE TABLE zones(zone_id INT,zone_name TEXT,city_id INT);INSERT INTO zones VALUES(1,'I',1),(2,'P',2),(3,'O',3);
   CREATE TABLE wards(ward_id INT,ward_name TEXT,zone_id INT);INSERT INTO wards VALUES(10,'I site',1),(20,'P site',2),(30,'O site',3);
   CREATE TABLE department(department_id INT,department_name TEXT);CREATE TABLE designation(designation_id INT,department_id INT,designation_name TEXT);
   CREATE TABLE employee(emp_id INT,name TEXT,emp_code TEXT,phone TEXT,ward_id INT,designation_id INT,face_embedding TEXT,face_confidence NUMERIC,face_id TEXT,self_attendance_enabled BOOLEAN);
   INSERT INTO employee(emp_id,name,ward_id) VALUES(1,'One',10),(2,'Two',20),(3,'Outside',30);
   CREATE TABLE attendance(emp_id INT,date DATE,punch_in_time TIMESTAMP,punch_out_time TIMESTAMP,mid_shift_punch_in_time TIMESTAMPTZ,leave_type TEXT);
   INSERT INTO attendance(emp_id,date,punch_in_time) VALUES(1,'2026-12-02','2026-12-02 09:00'),(2,'2026-12-02','2026-12-02 09:00'),(3,'2026-12-02','2026-12-02 09:00');
   CREATE TABLE users(user_id INT,name TEXT);INSERT INTO users VALUES(1,'I supervisor'),(2,'P supervisor'),(3,'O supervisor');
   CREATE TABLE supervisor_ward(supervisor_id INT,ward_id INT);INSERT INTO supervisor_ward VALUES(1,10),(2,20),(3,30);
   CREATE TABLE user_kothi_access(user_id INT,ward_id INT);CREATE TABLE supervisor_kothi(supervisor_id INT,ward_id INT);CREATE TABLE user_zone_access(user_id INT,zone_id INT);
  `);
  const call=async(method,url,extra={})=>{
   const scope={all:false,ids:[1,2]};const req={user:{role:'admin',user_id:7},cityScope:scope,zoneScope:{all:true,ids:[]},kothiScope:{all:true,ids:[]},body:{startDate:'2026-12-02',endDate:'2026-12-02'},query:{startDate:'2026-12-02',endDate:'2026-12-02'},...extra};
   const res={code:200,status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
   await routes.find(r=>r.method===method&&r.url===url).handler(req,res);return res;
  };
  for(const method of ['get','post']){
   const summary=await call(method,'/summary');assert.equal(summary.code,200,errors.join('\n'));assert.equal(summary.body.data.totalEmployees,2);
   const details=await call(method,'/');assert.equal(details.code,200,errors.join('\n'));assert.equal(details.body.data.length,2);
  }
  for(const url of ['/city-summary','/zone-summary']){
   const result=await call('post',url);assert.equal(result.code,200,errors.join('\n'));assert.equal(result.body.data.length,2);
  }
  const sites=await call('get','/kothi-list');assert.equal(sites.code,200,errors.join('\n'));assert.deepEqual(sites.body.data.map(r=>r.ward_id).sort(),[10,20]);
  const restricted=await call('get','/kothi-list',{kothiScope:{all:false,ids:[20]}});assert.equal(restricted.code,200,errors.join('\n'));assert.deepEqual(restricted.body.data.map(r=>r.ward_id),[20]);
  const top=await call('post','/top-supervisors');assert.equal(top.code,200,errors.join('\n'));assert.equal(top.body.data.length,2);
  const trend=await call('post','/attendance-trend');assert.equal(trend.code,200,errors.join('\n'));assert.equal(trend.body.data[0].present,2);
  for(const url of ['/summary','/city-summary','/zone-summary','/top-supervisors','/attendance-trend','/']){
   const denied=await call('post',url,{body:{city_id:3,startDate:'2026-12-02',endDate:'2026-12-02'}});assert.equal(denied.code,403,url);
  }
  const single=await call('post','/summary',{body:{city_id:2,startDate:'2026-12-02',endDate:'2026-12-02'}});assert.equal(single.body.data.totalEmployees,1);
  const empty=await call('post','/summary',{cityScope:{all:false,ids:[]}});assert.equal(empty.body.data.totalEmployees,0);
  const all=await call('post','/summary',{cityScope:{all:true,ids:[]}});assert.equal(all.body.data.totalEmployees,3);
  const moduleScoped=await call('post','/summary',{cityScope:{all:true,ids:[]},permissionCityIds:[2]});assert.equal(moduleScoped.body.data.totalEmployees,1,'dashboard module city grant also restricts the combined view');
  const moduleDenied=await call('post','/attendance-trend',{cityScope:{all:true,ids:[]},permissionCityIds:[2],body:{city_id:1,startDate:'2026-12-02',endDate:'2026-12-02'}});assert.equal(moduleDenied.code,403);
 }finally{await db.close();}
});
