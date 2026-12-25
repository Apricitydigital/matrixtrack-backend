const pool = require('../config/db');
const { getPermissionCityFilter } = require('../middleware/permissionMiddleware');
const { standaloneSelfAttendance, samePerson } = require('../utils/employeeMasterDirectory');
const { fail, uuid } = require('../utils/employeeRegistrationRequests');

const TAKEN = 'This UAN already belongs to another employee or request.';

const save = (work) => async (req, res) => {
  let client;
  try {
    const uan = typeof req.body?.uan === 'string' ? req.body.uan.trim() : null;
    // Blank removes a UAN that was saved by mistake.
    if (uan === null || !/^(\d{12})?$/.test(uan)) return res.status(400).json({ message: 'Enter a 12-digit UAN.' });
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('approved-self-attendance-list'))");
    const person = await work(client, req, uan || null);
    await client.query('COMMIT');
    res.json({ success: true, uan: uan || null, name: person.name, emp_code: person.emp_code });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (!error.status) console.error('Error saving UAN:', error.message);
    res.status(error.status || (['23505', '40001', '40P01', '55P03'].includes(error.code) ? 409 : 500)).json({
      message: error.status ? error.message : 'UAN could not be saved. No changes were made. Refresh and try again.',
    });
  } finally { client?.release(); }
};

async function updateRequest(client, id, before, uan, actorId) {
  if ((before || null) === uan) return;
  await client.query('UPDATE self_punch_requests SET uan=$1,no_uan=FALSE,updated_at=clock_timestamp() WHERE id=$2', [uan, id]);
  await client.query(`INSERT INTO self_punch_request_logs(request_id,action,performed_by_type,performed_by_id,note)
    VALUES($1,'viewed','admin',$2,$3)`, [id, actorId,
    `Employee details updated: ${JSON.stringify({ uan: { before: before || '', after: uan || '' } })}`]);
}

const saveEmployeeUan = save(async (client, req, uan) => {
  const employee = (await client.query(`SELECT e.emp_id,e.name,e.emp_code,e.phone,e.ward_id FROM employee e
    LEFT JOIN wards w ON w.ward_id=e.ward_id LEFT JOIN zones z ON z.zone_id=w.zone_id
    WHERE e.emp_id=$1 AND ($2::int[] IS NULL OR z.city_id=ANY($2)) AND ($3::int[] IS NULL OR e.ward_id=ANY($3))
    FOR UPDATE OF e`, [req.params.id, getPermissionCityFilter(req, 'employees', 'write'),
    req.kothiScope.all ? null : req.kothiScope.ids])).rows[0];
  if (!employee) fail('Employee not found.', 404);
  // Someone who also has a Self Attendance account keeps the same UAN on both records.
  const linked = (await standaloneSelfAttendance(client, { all: true }, { ids: [employee.ward_id] }))
    .filter((row) => row.request_id && samePerson(employee, row));
  if (uan && (await client.query(`SELECT 1 FROM employee WHERE uan=$1 AND emp_id<>$2
    UNION ALL SELECT 1 FROM employee_registration_requests WHERE uan=$1 AND status='pending'
    UNION ALL SELECT 1 FROM self_punch_requests WHERE uan=$1 AND status IN ('pending','approved') AND id::text<>ALL($3::text[])
    LIMIT 1`, [uan, employee.emp_id, linked.map((row) => row.request_id)])).rows.length) fail(TAKEN, 409);
  await client.query('UPDATE employee SET uan=$1 WHERE emp_id=$2', [uan, employee.emp_id]);
  for (const row of linked) await updateRequest(client, row.request_id, row.uan, uan, req.user.user_id);
  return employee;
});

const saveSelfAttendanceUan = save(async (client, req, uan) => {
  if (!uuid(req.params.id)) fail('Invalid request ID.');
  const request = (await client.query('SELECT id,full_name AS name,emp_code,city_id,uan FROM self_punch_requests WHERE id=$1 FOR UPDATE',
    [req.params.id])).rows[0];
  if (!request) fail('Request not found.', 404);
  const cityIds = getPermissionCityFilter(req, 'field-access-requests', 'write');
  if (cityIds !== null && !cityIds.includes(Number(request.city_id))) fail('This employee is outside your city access.', 403);
  // As on the request form, a regular employee may have the same UAN: they can be moving to Self Attendance.
  if (uan && (await client.query(`SELECT 1 FROM self_punch_requests
    WHERE uan=$1 AND id<>$2 AND status IN ('pending','approved') LIMIT 1`, [uan, request.id])).rows.length) fail(TAKEN, 409);
  await updateRequest(client, request.id, request.uan, uan, req.user.user_id);
  return request;
});

module.exports = { saveEmployeeUan, saveSelfAttendanceUan };
