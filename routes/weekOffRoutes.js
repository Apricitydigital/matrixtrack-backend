const router = require('express').Router();
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const { attachKothiScope } = require('../middleware/kothiScope');
const { authorize } = require('../middleware/permissionMiddleware');
const { todayIST } = require('../utils/selfAttendanceWeeklyOff');

const permission = 'self-attendance-weekly-off';
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (!error.status) console.error('[Week offs]', error.message);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Unable to manage week offs.' });
  }
};
// Covers both city and zone limits set in Admin Management.
const siteIds = (req) => (req.kothiScope?.all ? null : req.kothiScope?.ids || []);
const SITES = `FROM wards w LEFT JOIN sectors s ON s.sector_id = w.sector_id
  JOIN zones z ON z.zone_id = COALESCE(w.zone_id, s.zone_id) JOIN cities c ON c.city_id = z.city_id`;

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).getTime() > 0
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

async function requireSite(req, siteId) {
  if (!/^[1-9]\d{0,8}$/.test(String(siteId))) fail(400, 'Choose a site.');
  const { rows } = await pool.query(
    `SELECT 1 ${SITES} WHERE w.ward_id = $1 AND ($2::int[] IS NULL OR w.ward_id = ANY($2))`,
    [siteId, siteIds(req)]
  );
  if (!rows.length) fail(403, 'This site is outside your access.');
}

router.use(authenticate, attachKothiScope, (req, res, next) =>
  String(req.user?.role).toLowerCase() === 'admin' ? next() : res.status(403).json({ message: 'Admin access required.' }));

router.get('/', authorize(permission, 'view'), handle(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT w.ward_id AS id, w.ward_name AS name, z.zone_name, c.city_name,
       r.week_off_days, r.effective_from::text AS effective_from
     ${SITES} LEFT JOIN LATERAL (SELECT week_off_days, effective_from FROM week_off_rules
       WHERE site_id = w.ward_id ORDER BY id DESC LIMIT 1) r ON TRUE
     WHERE $1::int[] IS NULL OR w.ward_id = ANY($1) ORDER BY c.city_name, z.zone_name, w.ward_name`,
    [siteIds(req)]
  );
  res.json({ data: rows, today: todayIST() });
}));

router.get('/:siteId/employees', authorize(permission, 'view'), handle(async (req, res) => {
  await requireSite(req, req.params.siteId);
  const { rows } = await pool.query(
    `SELECT 'regular' AS kind, e.emp_id::text AS id, e.name, e.emp_code,
       COALESCE((SELECT r.week_off_days FROM week_off_rules r WHERE (r.emp_id = e.emp_id OR r.site_id = e.ward_id)
         AND r.effective_from <= $2::date ORDER BY r.id DESC LIMIT 1), '{}') AS week_off_days
     FROM employee e WHERE e.ward_id = $1::int
     UNION ALL
     SELECT 'self', p.id::text, p.full_name, p.emp_code, self_attendance_regular_week_off_days_at(p.id, $2::date)
     FROM self_attendance_employees p WHERE p.kothi_id = $1::int AND p.is_active = TRUE
     ORDER BY name, emp_code`,
    [req.params.siteId, todayIST()]
  );
  res.json({ data: rows });
}));

router.post('/', authorize(permission, 'write'), handle(async (req, res) => {
  const { site_id, employee_kind, employee_id, week_off_days: days, effective_from } = req.body || {};
  if (!Array.isArray(days) || !days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6))
    fail(400, 'Choose week-off days from Sunday to Saturday.');
  if (!isDate(effective_from)) fail(400, 'Choose a valid start date.');
  const forEmployee = employee_kind != null || employee_id != null;
  if (forEmployee && !['regular', 'self'].includes(employee_kind)) fail(400, 'Choose an employee.');
  await requireSite(req, site_id);
  if (forEmployee) {
    const { rows } = await pool.query(
      employee_kind === 'regular'
        ? 'SELECT 1 FROM employee WHERE emp_id::text = $1 AND ward_id = $2'
        : 'SELECT 1 FROM self_attendance_employees WHERE id::text = $1 AND kothi_id = $2 AND is_active = TRUE',
      [String(employee_id), site_id]
    );
    if (!rows.length) fail(404, 'This employee is not at the selected site.');
  }
  const column = !forEmployee ? 'site_id' : employee_kind === 'regular' ? 'emp_id' : 'self_attendance_id';
  await pool.query(
    `INSERT INTO week_off_rules(${column}, week_off_days, effective_from, set_by) VALUES($1, $2::int[], $3::date, $4)`,
    [forEmployee ? employee_id : site_id, [...new Set(days)].sort(), effective_from, req.user.user_id ?? req.user.id ?? req.user.userId]
  );
  res.json({ message: 'Week off saved.' });
}));

module.exports = router;
