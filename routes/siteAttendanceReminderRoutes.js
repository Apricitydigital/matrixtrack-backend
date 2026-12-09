const express = require('express');
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const { attachCityScope } = require('../middleware/cityScope');
const service = require('../utils/siteAttendanceReminders');
const { firebaseStatus } = require('../utils/firebasePush');
const router = express.Router();
const wrap = handler => async (req,res) => {
  try { await service.ensureSchema(); await handler(req,res); }
  catch (error) {
    if (!error.status) console.error('[Site reminders]',error.message);
    res.status(error.status || 500).json({ success:false,message:error.status ? error.message : 'Unable to manage attendance reminders.' });
  }
};
router.use(authenticate, async (req,res,next) => {
  try {
    const user = (await pool.query('SELECT email,role,is_deleted,permissions FROM users WHERE user_id=$1 LIMIT 1',[req.user.user_id || req.user.id || req.user.userId])).rows[0];
    const permissions = typeof user?.permissions === 'string' ? JSON.parse(user.permissions) : user?.permissions;
    const owners = [process.env.SUPER_ADMIN_EMAIL || 'mtadmin@apricitydigital.in',process.env.SUPER_ADMIN_DB_EMAIL || 'admin@gmail.com'].map(e=>e.trim().toLowerCase());
    if (user?.role==='admin' && !user.is_deleted && permissions?.is_active!==false && owners.includes(String(user.email).trim().toLowerCase())) return next();
    return res.status(403).json({success:false,message:'Only Super Admin can manage site attendance reminders.'});
  } catch (_) { return res.status(500).json({success:false,message:'Unable to validate reminder access.'}); }
}, attachCityScope);
const cities = req => req.cityScope?.all ? null : req.cityScope?.ids || [];
router.get('/',wrap(async (req,res) => {
  const search = String(req.query.search || '').trim();
  if (search.length>100) return res.status(400).json({success:false,message:'Search must be at most 100 characters.'});
  const page = Math.max(1,Math.min(100000,parseInt(req.query.page,10) || 1));
  const rows = (await pool.query(`SELECT w.ward_id site_id,w.ward_name site_name,c.city_name,z.zone_name,
    COALESCE(s.punch_in_enabled,FALSE) punch_in_enabled,COALESCE(to_char(s.punch_in_time,'HH24:MI'),'09:30') punch_in_time,
    COALESCE(s.punch_out_enabled,FALSE) punch_out_enabled,COALESCE(to_char(s.punch_out_time,'HH24:MI'),'18:40') punch_out_time,s.updated_at::text version,s.message_settings
    ${service.locationSql} LEFT JOIN site_attendance_reminder_settings s ON s.site_id=w.ward_id
    WHERE ($1::int[] IS NULL OR c.city_id=ANY($1)) AND ($2='' OR concat_ws(' ',w.ward_name,c.city_name,z.zone_name) ILIKE '%'||$2||'%')
    ORDER BY c.city_name,z.zone_name,w.ward_name,w.ward_id`,[cities(req),search])).rows;
  const data = rows.slice((page-1)*50,page*50);
  const activity = data.length ? (await pool.query(`SELECT site_id,COUNT(*) FILTER(WHERE status='sent')::int accepted,
    COUNT(*) FILTER(WHERE status='no-device')::int no_device,COUNT(*) FILTER(WHERE status IN ('retry','failed','sending','expired'))::int failed,
    COUNT(*) FILTER(WHERE status='queued')::int queued
    FROM site_attendance_reminder_deliveries WHERE site_id=ANY($1::int[]) AND reminder_date=(NOW() AT TIME ZONE 'Asia/Kolkata')::date GROUP BY site_id`,[data.map(s=>s.site_id)])).rows : [];
  const bySite = new Map(activity.map(r=>[r.site_id,r]));
  res.json({success:true,data:data.map(s=>({...s,message_settings:service.normalizeMessageSettings(s.message_settings ?? {}),activity:bySite.get(s.site_id) || {accepted:0,no_device:0,failed:0,queued:0}})),firebase:firebaseStatus(),pagination:{page,total:rows.length,pages:Math.max(1,Math.ceil(rows.length/50))}});
}));
router.patch('/:siteId',wrap(async (req,res) => {
  await service.saveSettings(service.siteId(req.params.siteId),req.body || {},req.user.user_id || req.user.id || req.user.userId,cities(req));
  res.json({success:true,message:'Daily site reminders saved (IST).'});
}));
router.post('/:siteId/send',wrap(async (req,res) => {
  const status = firebaseStatus();
  if (!status.configured) return res.status(503).json({success:false,message:'Add Firebase service account credentials on the backend before sending.'});
  const data = await service.run({site:service.siteId(req.params.siteId),type:req.body?.type,actor:req.user.user_id || req.user.id || req.user.userId,cities:cities(req)});
  res.json({success:true,data});
}));
module.exports = router;
