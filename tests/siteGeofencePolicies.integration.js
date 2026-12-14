const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm'),http=require('http'),{PassThrough}=require('stream'),express=require('express');
const {PGlite}=require('@electric-sql/pglite');
const id=n=>`c0000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function load(file,deps){const filename=path.resolve(__dirname,'..',file),module={exports:{}};vm.runInNewContext(fs.readFileSync(filename,'utf8'),{module,require:n=>{assert.ok(n in deps,n);return deps[n];},__dirname:path.dirname(filename),console,process:{env:{}},Date});return module.exports;}
function request(app,url,{method='GET',user=1,body}={}){return new Promise((resolve,reject)=>{const req=new http.IncomingMessage(new PassThrough());req.method=method;req.url=url;const bytes=body?Buffer.from(JSON.stringify(body)):null;req.headers={'x-user':String(user),...(bytes?{'content-type':'application/json','content-length':String(bytes.length)}:{})};const res=new http.ServerResponse(req),chunks=[];res.write=c=>{chunks.push(Buffer.from(c));return true;};res.end=c=>{if(c)chunks.push(Buffer.from(c));resolve({code:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())});return res;};app.handle(req,res,reject);if(bytes)req.push(bytes);req.push(null);});}
test('site policies override global in both punch validation and app status; scoped owner writes are versioned and audited',async()=>{
 const db=new PGlite();const query=async(sql,args=[])=>{if(/CREATE EXTENSION IF NOT EXISTS pgcrypto/.test(sql))return {rows:[]};return args.length?db.query(sql,args):(await db.exec(sql)).at(-1)||{rows:[]};};const pool={query,connect:async()=>({query,release(){}})};
 try{
 await db.exec(`CREATE TABLE users(user_id INT PRIMARY KEY,email TEXT,role TEXT,is_deleted BOOLEAN,permissions JSONB);
  INSERT INTO users VALUES(1,'admin@gmail.com','admin',FALSE,NULL),(2,'operator@example.test','admin',FALSE,NULL),(3,'admin@gmail.com','admin',TRUE,NULL),(4,'admin@gmail.com','employee',FALSE,NULL),(5,'admin@gmail.com','admin',FALSE,'{"is_active":false}');
  CREATE TABLE cities(city_id INT PRIMARY KEY,city_name TEXT);INSERT INTO cities VALUES(1,'City A'),(2,'City B');
  CREATE TABLE zones(zone_id INT PRIMARY KEY,zone_name TEXT,city_id INT);INSERT INTO zones VALUES(1,'Zone A',1),(2,'Zone B',2);
  CREATE TABLE sectors(sector_id INT PRIMARY KEY,zone_id INT);
  CREATE TABLE wards(ward_id INT PRIMARY KEY,ward_name TEXT,zone_id INT,sector_id INT);INSERT INTO wards VALUES(1,'Required site',1,NULL),(2,'Optional site',1,NULL),(3,'Default site',1,NULL),(99,'Outside site',2,NULL);
  CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,full_name TEXT,mobile TEXT,city_id INT,zone_id INT,ward_id INT,kothi_id INT,is_active BOOLEAN);
  INSERT INTO self_attendance_employees VALUES('${id(1)}','Worker A','9000000001',1,1,NULL,1,TRUE),('${id(2)}','Worker B','9000000002',1,1,NULL,2,TRUE),('${id(3)}','Worker C','9000000003',1,1,NULL,3,TRUE),('${id(4)}','Worker D','9000000004',1,1,NULL,NULL,TRUE);
  CREATE TABLE self_attendance_geofences(id UUID DEFAULT gen_random_uuid(),self_attendance_id UUID,is_active BOOLEAN DEFAULT TRUE,latitude FLOAT,longitude FLOAT,radius_meters INT,approved_at TIMESTAMPTZ DEFAULT NOW(),created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE self_attendance_geofence_requests(id UUID DEFAULT gen_random_uuid(),self_attendance_id UUID,status TEXT,kothi_id INT,created_at TIMESTAMPTZ DEFAULT NOW());`);
 const settings=load('utils/selfAttendanceFeatureSettings.js',{'../config/db':pool,fs,path});
 await settings.ensureSelfAttendanceFeatureSettingsSchema();
 const migration=fs.readFileSync(path.join(__dirname,'../db/migrations/20261202_site_geofence_policies.sql'),'utf8');await db.exec(migration);await db.exec(migration);
 const coordMigration=fs.readFileSync(path.join(__dirname,'../db/migrations/20261214_site_geofence_coordinates.sql'),'utf8');await db.exec(coordMigration);await db.exec(coordMigration);
 const api=load('controllers/selfAttendanceGeofenceController.js',{'../config/db':pool,'../utils/logger':{error:console.error,warn(){}},'../utils/selfAttendanceAccess':{},'../utils/geofencing':load('utils/geofencing.js',{'../config/db':pool}),'../utils/selfAttendanceGeofenceSchema':{ensureSelfAttendanceGeofenceSchema:async()=>{}},'../utils/selfAttendanceLeaveSchema':{ensureSelfAttendanceLeaveSchema:async()=>{}},'../utils/selfAttendanceFeatureSettings':settings,'../utils/selfAttendancePushService':{},'../utils/smsNotifier':{}});
 const permissions=load('middleware/permissionMiddleware.js',{'../config/db':pool,'../utils/userCityAccess':{fetchUserCityAccess:async()=>({all:false,ids:[1]})}});
 const sites=load('routes/selfAttendanceSiteGeofencePolicies.js',{'../utils/selfAttendanceGeofenceSchema':{ensureSelfAttendanceGeofenceSchema:async()=>{}},express,'../config/db':pool,'../middleware/permissionMiddleware':permissions,'../utils/selfAttendanceFeatureSettings':settings});
 const router=load('routes/selfAttendanceGeofencingAdminRoutes.js',{express,'../config/db':pool,'../middleware/authMiddleware':(req,res,next)=>{req.user={user_id:Number(req.headers['x-user']),email:'admin@gmail.com'};next();},'../middleware/permissionMiddleware':permissions,'../middleware/cityScope':{attachCityScope:(req,res,next)=>{req.cityScope={all:false,ids:[1]};next();}},'../controllers/selfAttendanceGeofenceController':api,'./selfAttendanceSiteGeofencePolicies':sites});
 const app=express();app.use(express.json());app.use(router);const base='/self-attendance-geofencing/site-policies';
 for(const user of [2,3,4,5]){assert.equal((await request(app,base,{user})).code,403,'fresh DB owner check rejects spoofed token email, deleted/inactive/wrong role');assert.equal((await request(app,base+'/1',{user,method:'PATCH',body:{policy:'required',expected_updated_at:null}})).code,403);}
 const directory=await request(app,base);assert.equal(directory.code,200);assert.equal(directory.body.data.length,3);assert.equal(directory.body.filters.cities.length,1);assert.equal(directory.body.default_required,false);
 const save=(site,policy,expected_updated_at=null)=>request(app,base+'/'+site,{method:'PATCH',body:{policy,expected_updated_at}});
 assert.equal((await save(99,'optional')).code,404);assert.equal((await save(1,'invalid')).code,400);assert.equal((await request(app,base+'?zone_id=-1')).code,400);
 const validate=(n,latitude=23,longitude=76)=>api.validateSelfAttendanceGeofenceAccess({selfAttendanceId:id(n),latitude,longitude});
 assert.equal((await validate(1)).allowed,true,'unchanged global default is optional');
 assert.equal((await save(1,'required')).code,200);assert.equal((await validate(1)).code,'SELF_ATTENDANCE_GEOFENCE_MISSING','explicit Required applies even with global OFF');
 await db.query('INSERT INTO self_attendance_geofences(self_attendance_id,latitude,longitude,radius_meters) VALUES($1,22.7,75.8,150)',[id(1)]);
 assert.equal((await validate(1,22.7,75.8)).allowed,true);assert.equal((await validate(1)).code,'SELF_ATTENDANCE_GEOFENCE_OUTSIDE');assert.equal((await validate(1,null,null)).code,'SELF_ATTENDANCE_GEOFENCE_LOCATION_REQUIRED');
 const readyList=(await request(app,base)).body.data;assert.equal(readyList.find(s=>s.site_id===1).approved_accounts,1);assert.equal(readyList.find(s=>s.site_id===2).approved_accounts,0);assert.equal(readyList.find(s=>s.site_id===1).total_accounts,1);
 await db.query("INSERT INTO self_attendance_geofence_requests(self_attendance_id,status,kothi_id) VALUES($1,'pending',2),($1,'rejected',2),($1,'pending',2)",[id(2)]);
 assert.equal((await request(app,base)).body.data.find(s=>s.site_id===2).pending_requests,2,'rollout counts pending requests, not old rejected requests');
 await db.query('UPDATE self_attendance_employees SET kothi_id=1 WHERE id=$1',[id(2)]);assert.equal((await request(app,base)).body.data.find(s=>s.site_id===2).pending_requests,2,'pending request stays with its requested site after an employee transfer');await db.query('UPDATE self_attendance_employees SET kothi_id=2 WHERE id=$1',[id(2)]);
 assert.equal((await save(2,'optional')).code,200);await settings.setSelfAttendanceGeofenceEnforcement({enabled:true,updatedBy:1});
 assert.equal((await validate(2,null,null)).allowed,true,'Optional bypasses fence checks even with global ON');assert.equal((await validate(1)).allowed,false,'changing second site leaves first Required site enforced');assert.equal((await validate(3)).code,'SELF_ATTENDANCE_GEOFENCE_MISSING');assert.equal((await validate(4)).code,'SELF_ATTENDANCE_GEOFENCE_MISSING','missing site uses required global default');
 await settings.setSelfAttendanceGeofenceEnforcement({enabled:false,updatedBy:1});assert.equal((await validate(1)).allowed,false,'explicit Required survives global OFF');assert.equal((await validate(2)).allowed,true);await settings.setSelfAttendanceGeofenceEnforcement({enabled:true,updatedBy:1});
 await db.query('UPDATE self_attendance_employees SET kothi_id=2 WHERE id=$1',[id(4)]);assert.equal((await validate(4)).allowed,true,'all employees mapped to Optional site use its rule');await db.query('UPDATE self_attendance_employees SET kothi_id=NULL WHERE id=$1',[id(4)]);
 const statusRes={status(n){this.code=n;return this;},json(value){this.body=value;return this;}};await api.getMyGeofenceStatus({self_attendance:{self_attendance_id:id(2)},query:{}},statusRes);assert.equal(statusRes.body.data.geofence_enforcement_enabled,false);assert.equal(statusRes.body.data.site_policy,'optional');assert.equal(statusRes.body.data.site_id,2);
 await db.query('UPDATE self_attendance_employees SET kothi_id=2 WHERE id=$1',[id(1)]);assert.equal((await validate(1)).allowed,true,'moving employee changes effective policy immediately');await db.query('UPDATE self_attendance_employees SET kothi_id=1 WHERE id=$1',[id(1)]);
 const version=(await request(app,base)).body.data.find(r=>r.site_id===1).version;
 assert.equal((await save(1,'optional')).code,409,'stale editor cannot overwrite policy');assert.equal((await save(1,'default',version)).code,200);assert.equal((await validate(1)).allowed,false,'reset returns to required global rule');
 await settings.setSelfAttendanceGeofenceEnforcement({enabled:false,updatedBy:1});assert.equal((await validate(1)).allowed,true);assert.equal((await validate(2)).allowed,true);
 assert.equal((await db.query('SELECT COUNT(*)::int n FROM self_attendance_geofence_site_policy_logs')).rows[0].n,3);
 await db.exec(`CREATE FUNCTION reject_policy_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$;CREATE TRIGGER reject_policy_audit BEFORE INSERT ON self_attendance_geofence_site_policy_logs FOR EACH ROW EXECUTE FUNCTION reject_policy_audit();`);
 assert.equal((await save(3,'required')).code,500);assert.equal((await validate(3)).allowed,true,'failed audit rolls back enforcement change');
 await db.query('UPDATE self_attendance_employees SET is_active=FALSE WHERE id=$1',[id(3)]);assert.equal((await validate(3)).allowed,false);

 // Site-level lat/lng geofence: employees on that site automatically match; other sites are isolated
 await db.exec('DROP TRIGGER reject_policy_audit ON self_attendance_geofence_site_policy_logs');
 await db.query('DELETE FROM self_attendance_geofences');
 await db.query('UPDATE self_attendance_employees SET is_active=TRUE WHERE id=$1',[id(3)]);
 assert.equal((await request(app,base+'/1',{method:'PATCH',body:{policy:'required',latitude:95,longitude:75,expected_updated_at:null}})).code,400);
 assert.equal((await request(app,base+'/1',{method:'PATCH',body:{policy:'required',latitude:22.7196,longitude:75.8577,radius_meters:10,expected_updated_at:null}})).code,400);
 const siteEnableRes=await request(app,base+'/1',{method:'PATCH',body:{policy:'required',latitude:22.7196,longitude:75.8577,radius_meters:150,expected_updated_at:null}});
 assert.equal(siteEnableRes.code,200);
 assert.equal((await request(app,base+'/3',{method:'PATCH',body:{policy:'required',latitude:23.0,longitude:76.0,radius_meters:150,expected_updated_at:null}})).code,200);
 assert.equal((await validate(1,22.7196,75.8577)).allowed,true,'assigned site employee punches automatically with site lat/lng');
 assert.equal((await validate(1,22.8,75.9)).code,'SELF_ATTENDANCE_GEOFENCE_OUTSIDE','assigned site employee outside radius is blocked');
 assert.equal((await validate(3,22.7196,75.8577)).code,'SELF_ATTENDANCE_GEOFENCE_OUTSIDE','other site employee cannot punch at site 1 coordinates');
 assert.equal((await validate(3,23.0,76.0)).allowed,true,'other site employee can punch at their own site 3 coordinates');
 const siteList=(await request(app,base)).body.data;
 assert.equal(siteList.find(s=>s.site_id===1).approved_accounts,1,'site geofence covers all active accounts on that site');
 assert.equal(siteList.find(s=>s.site_id===1).latitude,22.7196);
 }finally{await db.close();}
});
