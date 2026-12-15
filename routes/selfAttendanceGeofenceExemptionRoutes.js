const router = require('express').Router();
const pool = require('../config/db');
const authenticate = require('../middleware/authMiddleware');
const { attachCityScope } = require('../middleware/cityScope');
const { authorize } = require('../middleware/permissionMiddleware');
const { ensureSelfAttendanceFeatureSettingsSchema } = require('../utils/selfAttendanceFeatureSettings');

const permission = 'self-attendance-geofence-exemptions';
const wfhPermission = 'self-attendance-site-wfh';
const todayIST = "(statement_timestamp() AT TIME ZONE 'Asia/Kolkata')::date";
const sites = `FROM wards w
  LEFT JOIN sectors sec ON sec.sector_id = w.sector_id
  JOIN zones z ON z.zone_id = COALESCE(w.zone_id, sec.zone_id)
  JOIN cities c ON c.city_id = z.city_id`;
const policies = `LEFT JOIN self_attendance_geofence_site_policies p ON p.site_id = w.ward_id
  LEFT JOIN self_attendance_feature_settings g ON g.id = 1`;
const required = `CASE p.policy WHEN 'required' THEN TRUE WHEN 'optional' THEN FALSE
  ELSE COALESCE(g.geofence_enforcement_enabled, FALSE) END`;
const inScope = '($1::int[] IS NULL OR c.city_id = ANY($1))';
const currentEvent = `LEFT JOIN LATERAL (
  SELECT id, exempt FROM self_attendance_geofence_exemption_events
  WHERE employee_id = e.id AND site_id = e.kothi_id ORDER BY id DESC LIMIT 1
) latest ON TRUE`;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

const handle = fn => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (error) {
    if (!error.status) console.error('[Employee geofence exemptions]', error.message);
    res.status(error.status || 500).json({
      message: error.status ? error.message : 'Unable to manage employee geofence exemptions.',
    });
  }
};

router.use(authenticate, handle(async (req, res, next) => {
  const userId = req.user.user_id ?? req.user.id ?? req.user.userId;
  const { rows: [user] } = await pool.query(
    'SELECT user_id, email, role, permissions, is_deleted FROM users WHERE user_id = $1',
    [userId],
  );
  if (!user || user.is_deleted || user.permissions?.is_active === false) {
    fail(403, 'Active account required.');
  }
  req.user = { ...req.user, user_id: user.user_id, email: user.email, role: user.role };
  next();
}), attachCityScope);

function scopedAction(action, fn, module = permission) {
  return [authorize(module, action), handle(async (req, res) => {
    await ensureSelfAttendanceFeatureSettingsSchema();
    const scope = req.permissionScopes?.[`${module}:${action}`]
      ?? (action === 'view' ? req.permissionScopes?.[`${module}:write`] : null)
      ?? req.cityScope;
    await fn(req, res, scope.all ? null : Array.from(scope.ids));
  })];
}

function siteId(req) {
  const id = Number(req.params.siteId);
  if (!/^\d+$/.test(req.params.siteId) || id < 1 || id > 2147483647) {
    fail(400, 'Invalid site.');
  }
  return id;
}

function employeeId(req) {
  const id = req.params.employeeId;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    fail(400, 'Invalid employee.');
  }
  return id;
}

function wfhDate(req) {
  const value = req.params.date;
  const parsed = new Date(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000') ||
      !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    fail(400, 'Choose a valid WFH date.');
  }
  return value;
}

router.get('/site-wfh', scopedAction('view', async (req, res, scope) => {
  const { rows } = await pool.query(`
    SELECT w.ward_id AS site_id, w.ward_name AS site_name, c.city_name, z.zone_name,
      ${required} AS required
    ${sites} ${policies} WHERE ${inScope}
    ORDER BY required DESC, c.city_name, z.zone_name, w.ward_name, w.ward_id`, [scope]);
  const { rows: [clock] } = await pool.query(`SELECT ${todayIST}::text AS today`);
  res.json({ data: rows, today: clock.today });
}, wfhPermission));

router.get('/site-wfh/:siteId/:date', scopedAction('view', async (req, res, scope) => {
  const id = siteId(req);
  const date = wfhDate(req);
  const { rows } = await pool.query(`
    SELECT a.id::text, a.declared, a.reason, a.actor_user_id, a.actor_email, a.created_at
    ${sites} LEFT JOIN self_attendance_site_wfh_events a
      ON a.site_id = w.ward_id AND a.wfh_date = $3
    WHERE ${inScope} AND w.ward_id = $2 ORDER BY a.id DESC`, [scope, id, date]);
  if (!rows.length) fail(404, 'Site not found or outside your access.');
  res.json({ data: rows[0].id === null ? [] : rows });
}, wfhPermission));

router.patch('/site-wfh/:siteId/:date', scopedAction('write', async (req, res, scope) => {
  const id = siteId(req);
  const date = wfhDate(req);
  const { declared, expected_version: version, reason: input } = req.body || {};
  const reason = typeof input === 'string' ? input.trim() : '';
  if (typeof declared !== 'boolean' || !reason || reason.length > 500) {
    fail(400, 'Choose an action and enter a reason (1–500 characters).');
  }
  if (version !== null && (typeof version !== 'string' || !/^\d+$/.test(version))) {
    fail(400, 'Refresh the declaration before saving.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [site] } = await client.query(`
      SELECT w.ward_id ${sites} WHERE ${inScope} AND w.ward_id = $2 FOR UPDATE OF w`, [scope, id]);
    if (!site) fail(404, 'Site not found or outside your access.');
    const { rows: [clock] } = await client.query(`SELECT $1::date < ${todayIST} AS past`, [date]);
    if (clock.past) fail(400, 'Past WFH dates are read-only.');
    const { rows: [current] } = await client.query(`
      SELECT id::text, declared, reason FROM self_attendance_site_wfh_events
      WHERE site_id = $1 AND wfh_date = $2 ORDER BY id DESC LIMIT 1`, [id, date]);
    if ((current?.id ?? null) !== version) fail(409, 'This declaration changed. Refresh before saving.');
    if (!declared && !current?.declared) fail(409, 'No active WFH declaration to cancel.');
    if (current?.declared !== declared || current.reason !== reason) {
      await client.query(`
        INSERT INTO self_attendance_site_wfh_events
          (site_id, wfh_date, declared, reason, actor_user_id, actor_email)
        VALUES ($1, $2, $3, $4, $5, $6)`, [id, date, declared, reason, req.user.user_id, req.user.email]);
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}, wfhPermission));

router.get('/', scopedAction('view', async (req, res, scope) => {
  const { rows } = await pool.query(`
    SELECT w.ward_id AS site_id, w.ward_name AS site_name, c.city_name, z.zone_name,
      ${required} AS required
    ${sites} ${policies} WHERE ${inScope}
    AND (EXISTS (SELECT 1 FROM self_attendance_employees e WHERE e.kothi_id = w.ward_id AND e.is_active)
      OR EXISTS (SELECT 1 FROM self_attendance_geofence_exemption_events a WHERE a.site_id = w.ward_id))
    ORDER BY required DESC, c.city_name, z.zone_name, w.ward_name, w.ward_id`, [scope]);
  res.json({ data: rows });
}));

router.get('/:siteId/employees', scopedAction('view', async (req, res, scope) => {
  const search = String(req.query.search || '').trim();
  if (search.length > 100) fail(400, 'Search must be at most 100 characters.');
  const page = Math.max(1, Math.min(100000, parseInt(req.query.page, 10) || 1));
  const id = siteId(req);
  const { rows } = await pool.query(`
    SELECT e.id, e.full_name, RIGHT(e.mobile, 4) AS mobile_last_four,
      COALESCE(latest.exempt, FALSE) AS exempt, latest.id::text AS version
    ${sites} JOIN self_attendance_employees e ON e.kothi_id = w.ward_id
    ${currentEvent}
    WHERE ${inScope} AND w.ward_id = $2 AND e.is_active
      AND (strpos(lower(e.full_name), lower($3)) > 0 OR strpos(e.mobile, $3) > 0 OR e.id::text = $3)
    ORDER BY e.full_name, e.id LIMIT 51 OFFSET $4`, [scope, id, search, (page - 1) * 50]);
  res.json({ data: rows.slice(0, 50), has_more: rows.length > 50 });
}));

router.get('/:siteId/employees/:employeeId/history', scopedAction('view', async (req, res, scope) => {
  const { rows } = await pool.query(`
    SELECT a.id::text, a.exempt, a.reason, a.actor_user_id, a.actor_email, a.created_at
    ${sites} JOIN self_attendance_geofence_exemption_events a ON a.site_id = w.ward_id
    WHERE ${inScope} AND w.ward_id = $2 AND a.employee_id = $3 ORDER BY a.id DESC`,
  [scope, siteId(req), employeeId(req)]);
  res.json({ data: rows });
}));

router.patch('/:siteId/employees/:employeeId', scopedAction('write', async (req, res, scope) => {
  const id = siteId(req);
  const employee = employeeId(req);
  const { exempt, expected_version: version, reason: input } = req.body || {};
  const reason = typeof input === 'string' ? input.trim() : '';
  if (typeof exempt !== 'boolean' || !reason || reason.length > 500) {
    fail(400, 'Choose an action and enter a reason (1–500 characters).');
  }
  if (version !== null && (typeof version !== 'string' || !/^\d+$/.test(version))) {
    fail(400, 'Refresh the employee before saving.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [target] } = await client.query(`
      SELECT e.id ${sites} JOIN self_attendance_employees e ON e.kothi_id = w.ward_id
      WHERE ${inScope} AND w.ward_id = $2 AND e.id = $3 AND e.is_active
      FOR UPDATE OF e FOR SHARE OF w`, [scope, id, employee]);
    if (!target) fail(404, 'Active employee not found at this site or outside your access.');

    const { rows: [current] } = await client.query(`
      SELECT ${required} AS required, COALESCE(latest.exempt, FALSE) AS exempt, latest.id::text AS version
      FROM self_attendance_employees e JOIN wards w ON w.ward_id = e.kothi_id
      ${policies} ${currentEvent} WHERE e.id = $1`, [employee]);
    if (current.version !== version) fail(409, 'This exemption changed. Refresh before saving.');
    if (exempt && !current.required) fail(409, 'Geofencing is not enabled for this site.');

    if (current.exempt !== exempt) {
      await client.query(`
        INSERT INTO self_attendance_geofence_exemption_events
          (employee_id, site_id, exempt, reason, actor_user_id, actor_email)
        VALUES ($1, $2, $3, $4, $5, $6)`, [employee, id, exempt, reason, req.user.user_id, req.user.email]);
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}));

module.exports = router;
