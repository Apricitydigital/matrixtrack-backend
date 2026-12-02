const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),http=require('node:http');
const {PassThrough}=require('node:stream');
const express=require('express');
const head='00000000-0000-4000-8000-000000000001';
function load(file,deps){const module={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..',file),'utf8'),{require:n=>{assert.ok(n in deps,n);return deps[n];},module,console,process:{env:{}}});return module.exports;}
function request(app,url,options={}){return new Promise((resolve,reject)=>{
 const req=new http.IncomingMessage(new PassThrough());req.method=options.method||'GET';req.url=url;const encoded=options.body?Buffer.from(JSON.stringify(options.body)):null;
 req.headers={...options.headers,...(encoded?{'content-type':'application/json','content-length':String(encoded.length)}:{})};
 const res=new http.ServerResponse(req),chunks=[];res.write=c=>{chunks.push(Buffer.from(c));return true;};res.end=c=>{if(c)chunks.push(Buffer.from(c));try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())});}catch(e){reject(e);}return res;};
 app.handle(req,res,reject);if(encoded)req.push(encoded);req.push(null);
});}
test('employee inbox stays available without Head capabilities; team write routes require designation and preserve errors',async()=>{
 const seen=[];let capable=false;
 const auth=(req,res,next)=>{if(!req.headers.authorization)return res.status(401).json({message:'Sign in required.'});req.self_attendance={self_attendance_id:head};next();};
 const flow={pending:async(kind,id)=>{seen.push([kind,id]);return [{id:'mine'}];},respond:async(kind,id)=>{seen.push([kind,id]);return {};},createAction:async()=>{throw Object.assign(Error('Outside assigned site'),{status:403});}};
 const router=load('routes/punchoutFollowupRoutes.js',{'express':express,'../config/db':{},'../utils/punchoutAccountability':flow,'../middleware/selfAttendanceAuth':auth,'../utils/selfAttendancePunchCutoff':{ensurePunchCutoffSchema:async()=>{},capabilities:async()=>({can_view:capable})}});
 const app=express();app.use(express.json());app.use(router);const headers={authorization:'test'};
 assert.equal((await request(app,'/mine')).status,401);
 assert.equal((await request(app,'/mine',{headers})).body.data[0].id,'mine');
 assert.equal(seen[0].join(':'),'self_attendance:'+head);
 assert.equal((await request(app,'/',{headers})).status,403);
 assert.equal((await request(app,'/',{headers,method:'POST',body:{}})).status,403);
 assert.equal((await request(app,'/mine/any/respond',{headers,method:'POST',body:{reason:'Response'}})).status,200);
 capable=true;
 const denied=await request(app,'/',{headers,method:'POST',body:{site_id:2}});
 assert.equal(denied.status,403);assert.equal(denied.body.message,'Outside assigned site');
});
test('admin monitoring rereads current role, rejects inactive/deleted users, and passes assigned-city scope',async()=>{
 const scopes=[];let user={user_id:1,role:'admin',email:'reader@test.invalid',permissions:{cities:[1],view:true}};
 const pool={query:async()=>({rows:user?[user]:[]})};
 const flow={ensureSchema:async()=>{},filters:x=>x,report:async(db,scope)=>{scopes.push(scope);return {data:[],history:[],heads:[],summary:{}};}};
 const router=load('routes/punchoutMonitoringRoutes.js',{'express':express,'../config/db':pool,'../middleware/authMiddleware':(req,res,next)=>{req.user={id:1};next();},'../middleware/cityScope':{attachCityScope:(req,res,next)=>next()},'../middleware/permissionMiddleware':{authorize:()=> (req,res,next)=>req.user.permissions?.view?next():res.status(403).json({message:'Permission required'}),getPermissionCityFilter:req=>req.user.permissions.cities||[]},'../utils/punchoutAccountability':flow});
 const app=express();app.use(router);
 assert.equal((await request(app,'/')).status,200);assert.equal(scopes[0].cities.join(','),'1');
 user={...user,role:'supervisor'};assert.equal((await request(app,'/')).status,403);
 user={...user,role:'admin',permissions:{is_active:false,view:true}};assert.equal((await request(app,'/')).status,403);
 user={...user,is_deleted:true};assert.equal((await request(app,'/')).status,403);
 user={user_id:1,role:'admin',email:'reader@test.invalid',permissions:{}};assert.equal((await request(app,'/')).status,403);
 user={user_id:1,role:'super_admin',email:'owner@test.invalid'};assert.equal((await request(app,'/')).status,200);assert.equal(scopes.at(-1).cities,null);
});
