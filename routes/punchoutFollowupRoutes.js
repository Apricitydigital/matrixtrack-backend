const router = require('express').Router();
const pool = require('../config/db');
const flow = require('../utils/punchoutAccountability');
const auth = require('../middleware/selfAttendanceAuth');
const { capabilities,ensurePunchCutoffSchema } = require('../utils/selfAttendancePunchCutoff');
const wrap = handler => async(req,res) => {try{await handler(req,res);}catch(e){
  if(!e.status)console.error('[Punchout follow-up]',e.message);
  res.status(e.status||500).json({success:false,message:e.status?e.message:'Unable to process punch-out follow-up.'});
}};
router.use(auth);
router.get('/mine',wrap(async(req,res)=>res.json({success:true,data:await flow.pending('self_attendance',req.self_attendance.self_attendance_id)})));
router.post('/mine/:id/respond',wrap(async(req,res)=>res.json({success:true,data:await flow.respond('self_attendance',req.self_attendance.self_attendance_id,req.params.id,req.body||{})})));
router.use(async(req,res,next)=>{try{
  await ensurePunchCutoffSchema();
  const access=await capabilities(pool,req.self_attendance.self_attendance_id);
  if(!access.can_view)return res.status(403).json({success:false,message:'Assigned team designation required.'});
  next();
}catch(e){res.status(503).json({success:false,message:'Unable to check team access.'});}});
router.get('/',wrap(async(req,res)=>{
  await flow.ensureSchema();
  const f=flow.filters(req.query),result=await flow.report(pool,{actor:req.self_attendance.self_attendance_id},f);
  const page=Math.max(1,parseInt(req.query.page,10)||1),total=result.data.length;
  const data=result.data.slice((page-1)*25,page*25);
  for(const row of data)row.eligible_dates=await flow.eligibility(pool,row.employee_kind,row.employee_id,row.site_id,row.dates[0].date,true);
  res.json({success:true,...result,data,history:result.history.slice(0,100),pagination:{page,total,pages:Math.max(1,Math.ceil(total/25))}});
}));
router.post('/',wrap(async(req,res)=>res.json({success:true,data:await flow.createAction(req.self_attendance.self_attendance_id,req.body||{})})));
router.post('/:id/review',wrap(async(req,res)=>res.json({success:true,data:await flow.review(req.self_attendance.self_attendance_id,req.params.id)})));
module.exports=router;
