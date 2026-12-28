const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {PGlite}=require('@electric-sql/pglite');
const stub=(file,exports)=>{const filename=require.resolve(path.join('..',file));require.cache[filename]={id:filename,filename,loaded:true,exports};};

test('a manual mark blocks a later punch-in or leave with a clear message',async()=>{
 const db=new PGlite();
 try{
  await db.exec(`CREATE TABLE employee(emp_id INT PRIMARY KEY,ward_id INT);INSERT INTO employee VALUES(1,10),(2,10);
   CREATE TABLE attendance(attendance_id SERIAL PRIMARY KEY,emp_id INT,date DATE,ward_id INT,register_status TEXT,leave_type TEXT,leave_marked_by INT,leave_marked_at TIMESTAMPTZ,
    punch_in_time TIMESTAMP,punch_out_time TIME,mid_shift_punch_in_time TIMESTAMPTZ,latitude_in TEXT,longitude_in TEXT,in_address TEXT,punch_in_image TEXT,punched_in_by INT,updated_at TIMESTAMPTZ,out_address TEXT,latitude_out TEXT,longitude_out TEXT,UNIQUE(emp_id,date),
    CONSTRAINT attendance_register_evidence CHECK(register_status IS NULL OR (punch_in_time IS NULL AND punch_out_time IS NULL AND leave_type IS NULL)));
   INSERT INTO attendance(emp_id,date,ward_id,register_status) VALUES(1,'2026-12-25',10,'half-day'),(2,'2026-12-25',10,NULL);`);
  stub('config/db',{query:(sql,params)=>db.query(sql,params).then(r=>({...r,rowCount:r.rows.length||r.affectedRows||0}))});
  stub('middleware/authMiddleware',(req,res,next)=>{req.user={user_id:1,role:'admin'};next();});
  const router=require('../routes/appRoutes/newAttendaceRoutes');
  const call=(method,url,body)=>new Promise((resolve,reject)=>{
   const req={method,url,body,query:{},params:{},headers:{},get:()=>undefined};
   const res={statusCode:200,setHeader(){},status(code){this.statusCode=code;return this;},json(data){resolve({status:this.statusCode,body:data});return this;}};
   router.handle(req,res,error=>error?reject(error):resolve({status:404}));
  });
  const punch=attendance_id=>call('PUT','/',{attendance_id,punch_type:'IN',latitude:'1',longitude:'1',address:'Site',userId:1});
  const leave=emp_id=>call('POST','/mark-leave',{emp_id,leave_type:'CASUAL',date:'2026-12-25'});
  let response=await punch(1);assert.equal(response.status,409);assert.equal(response.body.error,'Attendance is already marked for this date.');
  response=await leave(1);assert.equal(response.status,409);assert.equal(response.body.error,'Attendance is already marked for this date.');
  assert.deepEqual((await db.query('SELECT register_status,punch_in_time,leave_type FROM attendance WHERE emp_id=1')).rows[0],{register_status:'half-day',punch_in_time:null,leave_type:null});
  assert.equal((await punch(2)).status,200);
  assert.ok((await db.query('SELECT punch_in_time FROM attendance WHERE emp_id=2')).rows[0].punch_in_time);
  // The partner API edits the row directly, so it relies on the database rule.
  const partner=(name,req)=>new Promise(resolve=>{const res={code:200,status(code){this.code=code;return this;},json(body){resolve({status:this.code,body});}};
   require('../controllers/externalApiController')[name]({params:{},apiKey:{},...req},res);});
  for(const refused of [await partner('editAttendance',{params:{attendanceId:'1'},body:{leave_type:'CASUAL'}}),await partner('markPunchOut',{body:{emp_id:1,date:'2026-12-25'}})]){
   assert.equal(refused.status,409,JSON.stringify(refused.body));assert.equal(refused.body.error.code,'ALREADY_MARKED');
  }
 }finally{await db.close();}
});
