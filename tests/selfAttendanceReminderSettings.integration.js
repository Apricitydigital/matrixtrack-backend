const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const {PGlite}=require('@electric-sql/pglite');
const id='00000000-0000-4000-8000-000000000001',other='00000000-0000-4000-8000-000000000002';
const response=()=>({code:200,status(code){this.code=code;return this;},json(body){this.body=body;return this;}});
test('reminder settings persist opt-out, expose the site IST schedule, and never alter attendance or cutoffs',async()=>{
 const db=new PGlite();try{
  await db.exec(`CREATE TABLE self_attendance_employees(id UUID PRIMARY KEY,reminder_enabled BOOLEAN,reminder_time TEXT,full_name TEXT,kothi_id INT DEFAULT 1);
   CREATE TABLE site_attendance_reminder_settings(site_id INT PRIMARY KEY,punch_in_enabled BOOLEAN,punch_in_time TIME,punch_out_enabled BOOLEAN,punch_out_time TIME);
   INSERT INTO site_attendance_reminder_settings VALUES(1,TRUE,'08:40',TRUE,'18:40');
   CREATE TABLE self_attendance_punch_cutoffs(self_attendance_id UUID PRIMARY KEY,cutoff_time TIME);
   CREATE TABLE self_attendance_records(id INT,self_attendance_id UUID,punch_in TIMESTAMPTZ);`);
  await db.query("INSERT INTO self_attendance_employees(id,reminder_enabled,reminder_time,full_name,kothi_id) VALUES($1,FALSE,'08:00','First',1),($2,TRUE,'07:00','Second',2)",[id,other]);
  await db.query("INSERT INTO self_attendance_punch_cutoffs VALUES($1,'09:30')",[id]);
  await db.query("INSERT INTO self_attendance_records VALUES(1,$1,'2026-10-26T04:00:00Z')",[id]);
  const module={exports:{}};vm.runInNewContext(fs.readFileSync('controllers/selfAttendanceReminderSettingsController.js','utf8'),{module,require:n=>n==='../config/db'?db:{ensureSchema:async()=>{}}});
  const api=module.exports;
  const call=async(action,body={},account=id)=>{const res=response();await api[action]({self_attendance:{self_attendance_id:account},body},res);return res;};
  const before=await db.query('SELECT * FROM self_attendance_records');
  let res=await call('getReminderSettings');assert.equal(res.body.data.reminder_enabled,false);assert.equal(res.body.data.reminder_time,'08:40');assert.equal(res.body.data.punch_out_time,'18:40');assert.equal(res.body.data.punch_out_enabled,true);
  res=await call('getReminderSettings',{},other);assert.equal(res.body.data.punch_in_enabled,false);assert.equal(res.body.data.punch_out_enabled,false);assert.equal(res.body.data.schedule_source,'site');
  res=await call('saveReminderSettings',{reminder_enabled:true,reminder_time:'06:00',self_attendance_id:other});assert.equal(res.code,200);assert.equal(res.body.data.reminder_enabled,true);assert.equal(res.body.data.reminder_time,'08:40');
  await call('saveReminderSettings',{reminder_enabled:false});assert.equal((await call('getReminderSettings')).body.data.reminder_enabled,false);
  assert.equal((await call('getReminderSettings',{},other)).body.data.reminder_enabled,true);
  for(const value of [undefined,'false',1,null])assert.equal((await call('saveReminderSettings',{reminder_enabled:value})).code,400);
  assert.equal((await call('getReminderSettings',{},'00000000-0000-4000-8000-000000000003')).code,404);
  assert.deepEqual(await db.query('SELECT * FROM self_attendance_records'),before);
  assert.equal((await db.query('SELECT cutoff_time::text FROM self_attendance_punch_cutoffs')).rows[0].cutoff_time,'09:30:00');
  assert.equal((await db.query('SELECT reminder_time FROM self_attendance_employees WHERE id=$1',[id])).rows[0].reminder_time,'08:00');
 }finally{await db.close();}
});
