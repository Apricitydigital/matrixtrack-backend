const express=require('express'),multer=require('multer'),crypto=require('node:crypto');
const pool=require('../config/db');
const service=require('../utils/employeeRegistrationRequests');
const {s3,PutObjectCommand,DeleteObjectCommand,GetObjectCommand}=require('../config/awsConfig');
const {getSignedUrl}=require('@aws-sdk/s3-request-presigner');
const {authorize,getPermissionCityFilter}=require('../middleware/permissionMiddleware');
const {attachCityScope}=require('../middleware/cityScope');
const {attachZoneScope}=require('../middleware/zoneScope');
const {attachKothiScope}=require('../middleware/kothiScope');
const app=express.Router(),admin=express.Router();
const bucket=()=>process.env.AWS_S3_BUCKET||process.env.S3_BUCKET_NAME;
const wrap=fn=>async(req,res)=>{try{await fn(req,res);}catch(e){if(!e.status)console.error('[EmployeeRegistrationRequests]',e.code||e.name);res.status(e.status||(e.code==='23505'?409:503)).json({success:false,message:e.status?e.message:e.code==='23505'?'An employee or pending request already uses these details.':'Unable to confirm this operation. Refresh and retry.'});}};
const broken=e=>e?.message==='Query read timeout'||['ECONNRESET','EPIPE','57P01','57P02','57P03'].includes(e?.code)||String(e?.code||'').startsWith('08');
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:15*1024*1024,files:1,fields:15}}).single('document');
const scope=(req,action)=>({cities:getPermissionCityFilter(req,'employee-registration-requests',action),zones:req.zoneScope.all?null:req.zoneScope.ids,sites:req.kothiScope.all?null:req.kothiScope.ids});
async function transaction(fn){
  const db=await pool.connect();let releaseError;
  try{await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='5s'");await service.lockIdentity(db);const result=await fn(db);await db.query('COMMIT');return result;}
  catch(e){if(broken(e))releaseError=e;else await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release(releaseError);}
}
app.use((req,res,next)=>{res.set('Cache-Control','no-store');next();});
app.use(require('../middleware/selfAttendanceAuth'));
app.get('/capabilities',wrap(async(req,res)=>res.json({success:true,can_verify:await service.canVerify(pool,req.self_attendance.self_attendance_id),can_submit:await service.canSubmit(pool,req.self_attendance.self_attendance_id)})));
app.get('/ho',wrap(async(req,res)=>{
  const data=await service.verificationQueue(pool,req.self_attendance.self_attendance_id);
  res.json({success:true,data});
}));
app.post('/ho/:id/verify',wrap(async(req,res)=>{
  const data=await service.verify(pool,req.self_attendance.self_attendance_id,req.params.id);
  res.json({success:true,data});
}));
app.post('/ho/:id/return',wrap(async(req,res)=>{
  const data=await service.returnForCorrection(pool,req.self_attendance.self_attendance_id,req.params.id,req.body?.reason);
  res.json({success:true,data});
}));
// Gate every Project Head endpoint before reading documents or request details.
app.use(async(req,res,next)=>{try{await service.assertSubmit(pool,req.self_attendance.self_attendance_id);next();}catch(e){res.status(e.status||503).json({success:false,message:e.status?e.message:'Unable to validate Project Head access.'});}});
app.get('/options',wrap(async(req,res)=>{
  const sites=(await pool.query(`SELECT w.ward_id,w.ward_name,z.zone_id,z.zone_name,c.city_id,c.city_name ${service.geography}
    WHERE EXISTS(SELECT 1 FROM self_attendance_site_access a WHERE a.self_attendance_id=$1 AND a.kothi_id=w.ward_id)
    ORDER BY c.city_name,z.zone_name,w.ward_name`,[req.self_attendance.self_attendance_id])).rows;
  const designations=(await pool.query(`SELECT d.department_id,d.department_name,ds.designation_id,ds.designation_name
    FROM designation ds JOIN department d ON d.department_id=ds.department_id ORDER BY d.department_name,ds.designation_name`)).rows;
  res.json({success:true,sites,designations,uan_version:2});
}));
app.get('/',wrap(async(req,res)=>{
  const rows=(await pool.query(`${service.details} WHERE r.submitted_by=$1 ORDER BY r.created_at DESC LIMIT 500`,[req.self_attendance.self_attendance_id])).rows;
  res.json({success:true,data:rows.map(service.safeRow)});
}));
app.post('/:id/correct',wrap(async(req,res)=>{
  const data=await transaction(db=>service.correct(db,req.self_attendance.self_attendance_id,req.params.id,req.body||{}));
  res.json({success:true,data});
}));
app.post(['/','/v2'],upload,wrap(async(req,res)=>{
  const row=service.validate(req.body,req.path==='/'),actor=req.self_attendance.self_attendance_id;
  if(!req.file?.buffer?.length)service.fail('Upload the Aadhar Card photo or document.');
  const bytes=req.file.buffer;
  const mime=bytes.subarray(0,5).toString()==='%PDF-'?'application/pdf':bytes.subarray(0,3).equals(Buffer.from([255,216,255]))?'image/jpeg':bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'?'image/webp':null;
  if(!mime)service.fail('Aadhar Card must be a JPG, PNG, WebP image or PDF (up to 15 MB).');
  await service.assertSubmit(pool,actor,row.ward_id);await service.validateMasters(pool,row);
  // A retry after a lost success response returns the original request without another upload.
  const old=(await pool.query('SELECT * FROM employee_registration_requests WHERE submitted_by=$1 AND request_key=$2',[actor,row.request_key])).rows[0];
  if(old){const result=await transaction(db=>service.submit(db,actor,row,null));return res.json({success:true,data:service.safeRow(result)});}
  await service.requireReviewer(pool,actor,row);
  if(!bucket())throw new Error('Registration document bucket unavailable');
  const ext={'application/pdf':'pdf','image/jpeg':'jpg','image/png':'png','image/webp':'webp'}[mime];
  const key=`aadhar/registration-requests/${crypto.randomUUID()}.${ext}`;
  const document={key,mime,name:String(req.file.originalname||`Aadhar.${ext}`).replace(/[\r\n\x00-\x1f]/g,'').slice(0,200)};
  await s3.send(new PutObjectCommand({Bucket:bucket(),Key:key,Body:bytes,ContentType:mime}));
  let commitAttempted=false,db,releaseError;
  try{
    db=await pool.connect();await db.query('BEGIN');await db.query("SET LOCAL lock_timeout='5s'");await service.lockIdentity(db);
    const result=await service.submit(db,actor,row,document);
    commitAttempted=true;await db.query('COMMIT');
    if(result.replayed)await s3.send(new DeleteObjectCommand({Bucket:bucket(),Key:key})).catch(()=>{});
    res.status(result.replayed?200:201).json({success:true,data:service.safeRow(result)});
  }catch(e){
    if(broken(e))releaseError=e;else if(db)await db.query('ROLLBACK').catch(()=>{});
    // Keep the document if COMMIT acknowledgement was lost; a retry can recover the request.
    if(!commitAttempted)await s3.send(new DeleteObjectCommand({Bucket:bucket(),Key:key})).catch(()=>{});
    throw e;
  }finally{if(db)db.release(releaseError);}
}));
admin.use((req,res,next)=>{res.set('Cache-Control','no-store');next();});
admin.use(require('../middleware/authMiddleware'));
admin.use(async(req,res,next)=>{
  try{
    const user=(await pool.query('SELECT role,permissions,is_deleted FROM users WHERE user_id=$1',[req.user.user_id])).rows[0];
    if(!user||user.is_deleted||user.permissions?.is_active===false)return res.status(403).json({success:false,message:'Active account required.'});
    req.user={...req.user,role:user.role};next();
  }catch(e){res.status(503).json({success:false,message:'Unable to validate account.'});}
});
admin.use(authorize('employee-registration-requests','view'),attachCityScope,attachZoneScope,attachKothiScope);
const readyForAdmin='(NOT r.no_uan OR r.ho_verified_at IS NOT NULL)';
admin.get('/',wrap(async(req,res)=>{
  const access=scope(req,'view'),status=req.query.status||'pending';
  if(!['pending','approved','rejected','all'].includes(status))service.fail('Choose a valid request status.');
  const page=Number(req.query.page||1);if(!service.positive(page)||page>100000)service.fail('Choose a valid page.');
  const filter=`WHERE ${readyForAdmin} AND ($1::int[] IS NULL OR c.city_id=ANY($1)) AND ($2::int[] IS NULL OR z.zone_id=ANY($2))
    AND ($3::int[] IS NULL OR r.ward_id=ANY($3)) AND ($4='all' OR r.status=$4)`;
  const params=[access.cities,access.zones,access.sites,status];
  const count=(await pool.query(`SELECT count(*) AS total FROM (${service.details} ${filter}) scoped`,params)).rows[0].total;
  const rows=(await pool.query(`${service.details} ${filter} ORDER BY r.created_at DESC,r.id LIMIT 50 OFFSET $5`,[...params,(page-1)*50])).rows;
  res.json({success:true,data:rows.map(service.safeRow),total:Number(count),page,page_size:50});
}));
admin.get('/:id/document',wrap(async(req,res)=>{
  if(!service.uuid(req.params.id))service.fail('Invalid request.');
  const row=(await pool.query(`${service.details} WHERE r.id=$1 AND ${readyForAdmin}`,[req.params.id])).rows[0];
  if(!row)service.fail('Request not found.',404);service.assertReviewScope(scope(req,'view'),row);
  const url=await getSignedUrl(s3,new GetObjectCommand({Bucket:bucket(),Key:row.aadhar_key,ResponseContentType:row.aadhar_mime,ResponseContentDisposition:'inline'}),{expiresIn:300});
  res.json({success:true,url,mime:row.aadhar_mime});
}));
admin.post('/:id/review',authorize('employee-registration-requests','write'),wrap(async(req,res)=>{
  const result=await transaction(db=>service.review(db,req.params.id,req.user.user_id,scope(req,'write'),req.body.decision,req.body.note??''));
  res.json({success:true,data:service.safeRow(result)});
}));
app.use((error,req,res,next)=>res.status(error.code==='LIMIT_FILE_SIZE'?413:400).json({success:false,message:'Upload one Aadhar Card image or PDF, up to 15 MB.'}));
module.exports={app,admin};
