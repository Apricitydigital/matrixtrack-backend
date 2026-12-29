const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {PGlite}=require('@electric-sql/pglite');

test('midnight uses nine hours; 07:00 closes only previous dates in both tables, independently of DB timezone',async()=>{
 const db=new PGlite();let instant='2026-12-01T18:30:00.000Z',queries=0;const logged=[];
 class Clock extends Date { constructor(...args){super(...(args.length?args:[instant]));} }
 try{
  await db.exec(`SET TIME ZONE 'America/Los_Angeles';
   CREATE TABLE attendance(attendance_id INT PRIMARY KEY,date DATE,punch_in_time TIMESTAMP,punch_out_time TIMESTAMP,duration TEXT,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT,updated_at TIMESTAMPTZ);
   CREATE TABLE self_attendance_records(id INT PRIMARY KEY,date DATE,punch_in TIMESTAMPTZ,punch_out TIMESTAMPTZ,auto_punched_out BOOLEAN DEFAULT FALSE,out_address TEXT);
   INSERT INTO attendance(attendance_id,date,punch_in_time,punch_out_time,out_address) VALUES
    (1,'2026-12-01','2026-12-01 15:00',NULL,NULL),
    (2,'2026-12-01','2026-12-01 15:00:01',NULL,NULL),
    (3,'2026-12-01','2026-12-01 23:39',NULL,NULL),
    (4,'2026-11-30','2026-11-30 23:59',NULL,NULL),
    (5,'2026-12-01','2026-12-01 10:00','2026-12-01 18:00','Manual location'),
    (6,'2026-12-01',NULL,NULL,NULL),
    (7,'2026-12-02','2026-12-02 06:00',NULL,NULL),
    (8,'2026-12-03','2026-12-03 06:00',NULL,NULL),
    (9,'2026-12-01','2026-12-03 06:00',NULL,NULL);
   INSERT INTO self_attendance_records SELECT attendance_id,date,punch_in_time AT TIME ZONE 'Asia/Kolkata',punch_out_time AT TIME ZONE 'Asia/Kolkata',FALSE,out_address FROM attendance;`);
  const pool={connect:async()=>({query:(sql,params)=>{queries++;return db.query(sql,params);},release(){}})};
  const module={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../utils/autoPunchOutScheduler.js'),'utf8'),{module,require:name=>name==='./attendanceLogger'?{logAttendance:async(action,entry)=>{assert.equal(action,'Automatic punch-out');assert.equal(entry.by.name,'System');logged.push(entry.kind+entry.recordId);}}:pool,process:{env:{AUTO_PUNCHOUT_HOURS:'8'}},console:{log(){},error(){}},Date:Clock});
  const run=module.exports.runAutoPunchOut;
  const midnight=await run({mode:'midnight'});assert.equal(midnight.error,undefined);assert.equal(midnight.regularProcessed,2);assert.equal(midnight.selfAttendanceProcessed,2);assert.equal(queries,2,'two batch statements, no employee-by-employee reads');
  for(const [table,id,out] of [['attendance','attendance_id','punch_out_time'],['self_attendance_records','id','punch_out']]){
   const rows=(await db.query(`SELECT ${id} id,auto_punched_out,${out} AS out,out_address FROM ${table} ORDER BY ${id}`)).rows;
   assert.deepEqual(rows.filter(r=>r.auto_punched_out).map(r=>r.id),[1,4],'exactly nine hours and older eligible records close');
   assert.equal(rows[1].out,null,'one second below nine hours remains open');assert.equal(rows[2].out,null,'23:39 punch survives midnight');
   assert.equal(rows[4].auto_punched_out,false);assert.equal(rows[4].out_address,'Manual location');
  }
  await new Promise(setImmediate);assert.deepEqual(logged.sort(),['regular1','regular4','self1','self4'],'each closed punch is logged once');
  assert.equal((await run({mode:'midnight'})).processed,0,'midnight retry is idempotent');
  instant='2026-12-02T01:30:00.000Z';
  const morning=await run({mode:'previous_day'});assert.equal(morning.error,undefined);assert.equal(morning.regularProcessed,2);assert.equal(morning.selfAttendanceProcessed,2);await new Promise(setImmediate);assert.equal(logged.length,8);
  for(const [table,id,out] of [['attendance','attendance_id','punch_out_time'],['self_attendance_records','id','punch_out']]){
   const rows=(await db.query(`SELECT ${id} id,auto_punched_out,${out} AS out,out_address FROM ${table} ORDER BY ${id}`)).rows;
   assert.deepEqual(rows.filter(r=>r.auto_punched_out).map(r=>r.id),[1,2,3,4]);
   assert.equal(rows[6].out,null,'same-day 06:00 punch must stay open at 07:00');assert.equal(rows[7].out,null,'future attendance date stays untouched');assert.equal(rows[8].out,null,'corrupt future punch timestamp cannot create negative duration');
   assert.equal(rows[5].out,null,'missing punch-in stays untouched');assert.equal(rows[4].out_address,'Manual location');
  }
  assert.equal((await db.query('SELECT duration FROM attendance WHERE attendance_id=3')).rows[0].duration,'07:21','23:39 to 07:00 retains the actual auto-close interval');
  assert.equal((await db.query("SELECT to_char(punch_out AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI:SS') AS wall_time FROM self_attendance_records WHERE id=3")).rows[0].wall_time,'2026-12-02 07:00:00');
  assert.equal((await run({mode:'previous_day'})).processed,0,'morning retry is idempotent');
  await assert.rejects(run({mode:'unknown'}),/Invalid auto punch-out policy/);
 }finally{await db.close();}
});

test('two fixed IST schedules dispatch their own policy; disabled/non-primary instances register none',async()=>{
 const source=fs.readFileSync(path.join(__dirname,'../app.js'),'utf8');
 const section=source.slice(source.indexOf('const AUTO_PUNCHOUT_CRON_ENABLED'),source.indexOf('// Run after the 07:00 auto-close'));
 const setup=(enabled=true,primary=true)=>{const schedules=[],calls=[];
  vm.runInNewContext(section,{process:{env:{AUTO_PUNCHOUT_CRON_ENABLED:String(enabled),AUTO_PUNCHOUT_CRON_EXPR:'0 23 * * *',AUTO_PUNCHOUT_HOURS:'8'}},isPrimaryCronInstance:primary,cron:{schedule:(expression,callback,options)=>schedules.push({expression,callback,options})},runAutoPunchOut:async options=>calls.push(options.mode),console:{log(){}}});return {schedules,calls};};
 const f=setup();assert.deepEqual(f.schedules.map(s=>s.expression),['0 0 * * *','0 7 * * *']);
 for(const s of f.schedules){assert.equal(s.options.timezone,'Asia/Kolkata');await s.callback();}
 assert.deepEqual(f.calls,['midnight','previous_day']);assert.equal(setup(false).schedules.length,0);assert.equal(setup(true,false).schedules.length,0);assert.ok(!section.includes('setInterval'));
});
