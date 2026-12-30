const router = require('express').Router();
const authenticate = require('../middleware/authMiddleware');
const { attachKothiScope } = require('../middleware/kothiScope');
const { authorize } = require('../middleware/permissionMiddleware');
const { todayIST } = require('../utils/selfAttendanceWeeklyOff');
const { fetchAttendanceLogs } = require('../utils/s3Logger');

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
  && new Date(value).toISOString().startsWith(value);

router.use(authenticate, attachKothiScope, (req, res, next) =>
  String(req.user?.role).toLowerCase() === 'admin' ? next() : res.status(403).json({ message: 'Admin access required.' }));

router.get('/', authorize('activity-logs', 'view'), async (req, res) => {
  const date = String(req.query.date || todayIST());
  if (!isDate(date)) return res.status(400).json({ message: 'Choose a valid date.' });
  try {
    const siteIds = req.kothiScope?.all ? null : req.kothiScope?.ids || [];
    res.json({ ...(await fetchAttendanceLogs(date, { search: String(req.query.search || ''), siteIds })), date });
  } catch (error) {
    console.error('[AttendanceLog] read failed:', error.message);
    res.status(500).json({ message: 'Unable to load attendance logs.' });
  }
});

module.exports = router;
