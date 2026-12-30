const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');

test('overnight Home status and manual punch-out keep the original attendance date',async()=>{
 const db=new PGlite();let instant='2026-12-03T00:05:00+05:30',blocked=false,geo=true,face=true,faceCalls=0,afterFace;
 const person='00000000-0000-4000-8000-000000000001',other='00000000-0000-4000-8000-000000000002';
 class Clock extends Date{constructor(...args){super(...(args.length?args:[instant]));}}
 const query=async(sql,args=[])=>{
  let values=[...args];
  if(/\bNOW\(\)/i.test(sql)){values.push(instant);sql=sql.replace(/\bNOW\(\)/gi,`$${values.length}::timestamptz`);}
  return values.length?db.query(sql,values):(await db.exec(sql)).at(-1)||{rows:[]};
 };
 const pool={query,connect:async()=>({query,release(){}})},access=()=>({is_attendance_blocked:blocked});
 const deps={
  '../config/db':pool,'../utils/selfAttendanceRecordsSite':{hasAttendanceSite:async()=>true},
  '../utils/selfAttendanceRecordsIdentity':{attendanceSourceIds:id=>[id]},
  '../utils/selfAttendanceRecordsBlock':{ensureAttendanceBlockSchema:async()=>{},lockAttendanceProfiles:async()=>{},getAttendanceBlock:async()=>access(),sendBlocked:(res)=>res.status(403).json({code:'ATTENDANCE_BLOCKED'}),loadPunchInContext:async()=>({profile:{is_active:true},cutoff:{is_late:false,attempted_at:instant},block:access()})},
  '../utils/selfAttendancePunchCutoff':{ensurePunchCutoffSchema:async()=>{},getPunchSettings:async()=>({enabled:false}),loadPunchApprovals:async()=>new Map(),approvalProgress:()=>null},
  '../utils/logger':{info(){},warn(){},error:(label,error)=>console.error(label,error)},
  '../utils/faceService':{verifyFaceMatch:async()=>{faceCalls++;if(afterFace)await afterFace();return {isMatch:face};}},
  '../config/awsConfig':{},'../utils/s3SelfPunch':{uploadToS3:async()=>null},
  '../utils/selfAttendanceLeaveSchema':{ensureSelfAttendanceLeaveSchema:async()=>{}},
  '../utils/cityTrafficCost':{trackSuccessfulAttendanceEvent(){}},'../utils/attendanceLogger':{logAttendance(){}},
  './selfAttendanceGeofenceController':{validateSelfAttendanceGeofenceAccess:async()=>({allowed:geo})},
  './consentController':{logUserConsent:async()=>{}},
 };
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../controllers/selfAttendanceRecordsController.js'),'utf8'),{module,require:name=>{assert.ok(name in deps,name);return deps[name];},console,Date:Clock,Buffer,process:{env:{SELF_ATTENDANCE_LIVENESS_ENABLED:'false'}}});
 const controller=module.exports;
 const call=async(method,id=person)=>{const res={code:200,status(code){this.code=code;return this;},json(body){this.body=body;return this;}};await controller[method]({self_attendance:{self_attendance_id:id,city_id:1,zone_id:1,ward_id:1,kothi_id:1},headers:{},query:{},body:{selfie_base64:'eA==',latitude:22,longitude:75}},res);return res;};
 try{
  await db.exec(`CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,is_active BOOLEAN,selfie_url TEXT,city_id INT,zone_id INT,ward_id INT,kothi_id INT);
   INSERT INTO self_attendance_employees VALUES('${person}',TRUE,'photo',1,1,1,1),('${other}',TRUE,'photo',1,1,1,1);
   CREATE TABLE self_attendance_records(id SERIAL PRIMARY KEY,self_attendance_id UUID,date DATE,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ,attempted_punch_in TIMESTAMPTZ,punch_approval_status TEXT DEFAULT 'accepted',punch_cutoff TIME,ward_id INT,zone_id INT,city_id INT,kothi_id INT,punch_in_latitude FLOAT,punch_in_longitude FLOAT,punch_out_latitude FLOAT,punch_out_longitude FLOAT,punch_in_photo_url TEXT,punch_out_photo_url TEXT,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT,UNIQUE(self_attendance_id,date));
   CREATE TABLE self_attendance_holidays(id SERIAL,holiday_name TEXT,description TEXT,holiday_date DATE,city_id INT,zone_id INT,ward_id INT,kothi_id INT,created_at TIMESTAMPTZ);
   CREATE TABLE self_attendance_punch_cutoffs(self_attendance_id UUID,cutoff_time TIME);
   CREATE TABLE self_attendance_leave_requests(self_attendance_id UUID,requested_date DATE,status TEXT,leave_type TEXT);
   CREATE FUNCTION self_attendance_is_week_off(UUID,DATE) RETURNS BOOLEAN LANGUAGE SQL AS 'SELECT FALSE';
   INSERT INTO self_attendance_records(self_attendance_id,date,punch_in) VALUES('${person}','2026-12-02','2026-12-02T23:35:00+05:30'),('${other}','2026-12-02','2026-12-02T23:15:03+05:30');
  `);
  let status=await call('getTodayStatus');assert.equal(status.code,200);assert.equal(status.body.data.status,'present');assert.equal(status.body.data.date,'2026-12-02');assert.equal(status.body.data.current_date,'2026-12-03');assert.equal(status.body.data.is_overnight_shift,true);assert.equal(status.body.data.punch_out,null);
  assert.equal(new Date(status.body.data.punch_in).toISOString(),'2026-12-02T18:05:00.000Z','the working timer receives the real previous-day punch');
  assert.equal((await call('punchIn')).body.code,'OPEN_SHIFT_EXISTS');assert.equal(faceCalls,0,'second punch-in is blocked before face work');
  blocked=true;assert.equal((await call('punchOut')).body.code,'ATTENDANCE_BLOCKED');blocked=false;
  geo=false;assert.equal((await call('punchOut')).code,403);assert.equal(faceCalls,0);geo=true;
  face=false;assert.equal((await call('punchOut')).code,403);face=true;
  // Today's leave must not prohibit closing yesterday's legitimate shift.
  await query("INSERT INTO self_attendance_leave_requests VALUES($1,'2026-12-03','approved','UNPAID')",[person]);
  const out=await call('punchOut');assert.equal(out.code,200);assert.equal(out.body.attendance_date,'2026-12-02');assert.equal(Number(out.body.hours_worked),0.5);
  const saved=(await query('SELECT date::text,punch_out,auto_punched_out FROM self_attendance_records WHERE self_attendance_id=$1',[person])).rows;
  assert.equal(saved.length,1);assert.equal(saved[0].date,'2026-12-02');assert.equal(saved[0].auto_punched_out,false);
  assert.equal((await query('SELECT punch_out FROM self_attendance_records WHERE self_attendance_id=$1',[other])).rows[0].punch_out,null,'another employee stays untouched');
  assert.equal((await call('punchOut')).code,409,'repeat punch-out is denied');
  status=await call('getTodayStatus');assert.equal(status.body.data.punch_in,null,'closed prior-day shift is not shown as a new-day punch');
  // A scheduler close during biometrics must win; no overwrite or second close.
  afterFace=async()=>{await query('UPDATE self_attendance_records SET punch_out=NOW(),auto_punched_out=TRUE WHERE self_attendance_id=$1',[other]);};
  assert.equal((await call('punchOut',other)).code,409);afterFace=null;
  await query('UPDATE self_attendance_records SET punch_out=NULL,auto_punched_out=FALSE WHERE self_attendance_id=$1',[other]);
  instant='2026-12-03T07:00:00+05:30';assert.equal((await call('getTodayStatus',other)).body.data.punch_in,null,'previous shift handoff ends at the existing 07:00 policy');
  await query("INSERT INTO self_attendance_records(self_attendance_id,date,punch_in) VALUES($1,'2026-12-03','2026-12-03T06:30:00+05:30')",[other]);
  assert.equal((await call('getTodayStatus',other)).body.data.status,'present','a current-day 06:30 punch stays open at 07:00');
  await query('DELETE FROM self_attendance_records WHERE self_attendance_id=$1',[other]);
  instant='2027-01-01T00:05:00+05:30';await query("INSERT INTO self_attendance_records(self_attendance_id,date,punch_in) VALUES($1,'2026-12-31','2026-12-31T23:35:00+05:30')",[other]);
  assert.equal((await call('getTodayStatus',other)).body.data.date,'2026-12-31','month/year rollover also returns the open shift');
 }finally{await db.close();}
});
