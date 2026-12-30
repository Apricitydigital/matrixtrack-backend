const pool = require('../config/db');
const { uploadAttendanceLog } = require('./s3Logger');

const wall = (column) => `TO_CHAR(${column}, 'YYYY-MM-DD HH24:MI:SS')`;
const ist = (column) => wall(`${column} AT TIME ZONE 'Asia/Kolkata'`);
// $1 record, $2 person (needed only once the record is deleted), $3 its date, $4/$5 who marked it.
const details = (columns, from) => `SELECT ${columns}, w.ward_id AS site_id, w.ward_name AS site_name,
  TO_CHAR(COALESCE(a.date, $3::date), 'YYYY-MM-DD') AS date,
  COALESCE((SELECT u.name FROM users u WHERE u.user_id = $4::int), (SELECT s.full_name FROM self_attendance_employees s WHERE s.id = $5::uuid)) AS marked_by
  ${from}`;
const QUERIES = {
  regular: details(
    `'regular' AS kind, e.emp_id::text AS person_id, e.name, e.emp_code, ${wall('a.punch_in_time')} AS punch_in,
     ${ist('a.mid_shift_punch_in_time')} AS mid_shift_punch_in, ${wall('a.punch_out_time')} AS punch_out, NULL AS late_punch_in`,
    `FROM employee e LEFT JOIN attendance a ON a.attendance_id = $1 LEFT JOIN wards w ON w.ward_id = COALESCE(a.ward_id, e.ward_id)
     WHERE e.emp_id = COALESCE((SELECT emp_id FROM attendance WHERE attendance_id = $1), $2::int)`
  ),
  self: details(
    `'self' AS kind, p.id::text AS person_id, p.full_name AS name, p.emp_code, ${ist('a.punch_in')} AS punch_in,
     NULL AS mid_shift_punch_in, ${ist('a.punch_out')} AS punch_out, ${ist('a.attempted_punch_in')} AS late_punch_in`,
    `FROM self_attendance_employees p LEFT JOIN self_attendance_records a ON a.id = $1 LEFT JOIN wards w ON w.ward_id = p.kothi_id
     WHERE p.id = COALESCE((SELECT self_attendance_id FROM self_attendance_records WHERE id = $1), $2::uuid)`
  ),
};

// Call after the attendance is saved. It never throws, so callers do not wait for it:
// a log problem must not stop someone from punching.
async function logAttendance(description, { kind = 'regular', recordId = null, personId = null, date = null, by = {} }) {
  try {
    const timestamp = new Date().toISOString();
    const { rows } = await pool.query(QUERIES[kind], [recordId, personId, date, by.userId ?? null, by.selfId ?? null]);
    if (!rows.length) throw new Error('attendance record not found');
    const { marked_by: markedBy, ...attendance } = rows[0];
    await uploadAttendanceLog({ timestamp, actor: { name: by.name || markedBy }, action: { description }, attendance });
  } catch (error) {
    console.error('[AttendanceLog]', description, error.message);
  }
}

module.exports = { logAttendance };
