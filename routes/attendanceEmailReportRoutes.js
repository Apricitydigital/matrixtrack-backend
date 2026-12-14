const express = require('express');
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const {attachCityScope} = require('../middleware/cityScope');
const {isOwner} = require('../utils/attendanceEmailAccess');
const service = require('../utils/attendanceEmailReports');
const router = express.Router();
const actor = req => req.user.user_id || req.user.id || req.user.userId;
const cities = req => req.cityScope?.all ? null : req.cityScope?.ids || [];
const id = raw => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw Object.assign(new Error('Invalid report or site.'),{status:400});
  return n;
};
const wrap = handler => async (req,res) => {
  try { await service.ensureSchema(); await handler(req,res); }
  catch (e) {
    if (!e.status) console.error('[Attendance email API]',e.message);
    res.status(e.status || 500).json({success:false,message:e.status ? e.message : 'Unable to manage attendance email reports.'});
  }
};
router.use(authenticate,async (req,res,next) => {
  try {
    const user = (await pool.query('SELECT * FROM users WHERE user_id=$1 LIMIT 1',[actor(req)])).rows[0];
    if (!isOwner(user)) return res.status(403).json({success:false,message:'Only Super Admin can manage MatrixTrack Update.'});
    next();
  } catch (_) { res.status(500).json({success:false,message:'Unable to validate report access.'}); }
},attachCityScope);
router.get('/',wrap(async (req,res) => res.json({success:true,data:await service.list(cities(req)),mail_configured:service.configured()})));
router.get('/sites',wrap(async (req,res) => res.json({success:true,data:await service.sites(cities(req))})));
router.get('/sites/:id/employees',wrap(async (req,res) => res.json({success:true,data:await service.employees(id(req.params.id),cities(req))})));
router.post('/',wrap(async (req,res) => res.status(201).json({success:true,data:await service.save(null,req.body,actor(req),cities(req))})));
router.put('/:id',wrap(async (req,res) => res.json({success:true,data:await service.save(id(req.params.id),req.body,actor(req),cities(req))})));
router.post('/:id/preview',wrap(async (req,res) => {
  const report = await service.getReport(id(req.params.id),cities(req));
  res.json({success:true,data:await service.preview(report,new Date(),cities(req))});
}));
router.get('/:id/history',wrap(async (req,res) => res.json({success:true,data:await service.history(id(req.params.id),cities(req))})));
router.post('/:id/send',wrap(async (req,res) => res.json({success:true,data:await service.dispatch(id(req.params.id),{cities:cities(req),actor:actor(req),manual:true})})));
module.exports = router;
