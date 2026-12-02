const router = require('express').Router();
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const { attachCityScope } = require('../middleware/cityScope');
const { authorize, getPermissionCityFilter } = require('../middleware/permissionMiddleware');
const flow = require('../utils/punchoutAccountability');
const moduleName = 'dashboard';
const wrap = handler => async (req, res) => {
  try { await handler(req, res); }
  catch (error) {
    if (!error.status) console.error('[PunchoutMonitoring]', error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to load punch-out monitoring.' });
  }
};

router.use(authenticate);
router.use(async (req, res, next) => {
  try {
    const id = req.user?.user_id || req.user?.id || req.user?.userId;
    const user = (await pool.query('SELECT user_id,name,email,role,permissions,is_deleted FROM users WHERE user_id=$1', [id])).rows[0];
    let permissions = user?.permissions;
    if (typeof permissions === 'string') permissions = JSON.parse(permissions);
    if (!user || user.is_deleted || !['admin','super_admin','superadmin'].includes(user.role) || permissions?.is_active === false)
      return res.status(403).json({ success: false, message: 'Active admin account required.' });
    const owners = [process.env.SUPER_ADMIN_EMAIL || 'mtadmin@apricitydigital.in', process.env.SUPER_ADMIN_DB_EMAIL || 'admin@gmail.com'];
    req.monitoringOwner = ['super_admin','superadmin'].includes(user.role) || permissions?.role_type === 'super_admin' ||
      owners.some(email => email.trim().toLowerCase() === String(user.email || '').trim().toLowerCase());
    req.monitoringActor = user;
    req.user = { ...req.user, user_id: user.user_id, role: 'admin', permissions };
    next();
  } catch (error) { res.status(503).json({ success: false, message: 'Unable to validate admin access.' }); }
});
router.use(attachCityScope);
const permission = action => (req, res, next) => {
  req.monitoringAction = action;
  return req.monitoringOwner ? next() : authorize(moduleName, action)(req, res, next);
};
const scope = req => getPermissionCityFilter(req, moduleName, req.monitoringAction);

router.get('/filters',permission('view'),wrap(async(req,res)=>{
  const cities=req.monitoringOwner?null:scope(req);
  const {rows}=await pool.query(`SELECT w.ward_id id,w.ward_name name,z.zone_id,z.zone_name,c.city_id,c.city_name
    FROM wards w LEFT JOIN zones z ON z.zone_id=COALESCE(w.zone_id,(SELECT zone_id FROM sectors WHERE sector_id=w.sector_id))
    LEFT JOIN cities c ON c.city_id=z.city_id WHERE ($1::int[] IS NULL OR c.city_id=ANY($1)) ORDER BY c.city_name,z.zone_name,w.ward_name`,[cities]);
  res.json({success:true,data:rows});
}));
router.get('/',permission('view'),wrap(async(req,res)=>{
  await flow.ensureSchema();
  const f=flow.filters(req.query),result=await flow.report(pool,{cities:req.monitoringOwner?null:scope(req)},f);
  const page=Math.max(1,parseInt(req.query.page,10)||1),activityPage=Math.max(1,parseInt(req.query.activity_page,10)||1);
  const activity=result.history.filter(h=> f.status==='all'|| (f.status==='pending'?h.action==='ask_reason'&&!h.submitted_at:f.status==='submitted'?h.submitted_at&&!h.reviewed_at:f.status==='reviewed'?h.reviewed_at:f.status==='notified'?h.action==='notify':false));
  res.json({success:true,...result,data:result.data.slice((page-1)*25,page*25),history:activity.slice((activityPage-1)*25,activityPage*25),
    pagination:{page,total:result.data.length,pages:Math.max(1,Math.ceil(result.data.length/25))},
    activity_pagination:{page:activityPage,total:activity.length,pages:Math.max(1,Math.ceil(activity.length/25))}});
}));
module.exports=router;
