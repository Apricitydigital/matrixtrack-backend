/**
 * Two daily IST policies:
 * midnight: previous-date open punches with at least nine elapsed hours;
 * previous_day: at 07:00 close every previous-date open punch, regardless of hours.
 * Today's punches and completed/manual punch-outs are never closed again.
 */
const pool = require('../config/db');
const { logAttendance } = require('./attendanceLogger');
const MIDNIGHT_MINIMUM_HOURS = 9;

async function runAutoPunchOut({ mode = 'midnight' } = {}) {
  if (!['midnight', 'previous_day'].includes(mode)) throw new Error('Invalid auto punch-out policy');
  // Pin one instant for both tables, including the IST date boundary.
  const runAt = new Date().toISOString();
  let client;
  try {
    client = await pool.connect();
    const regular = await client.query(
      `WITH updated AS (
        UPDATE attendance a SET
          punch_out_time = $1::timestamptz AT TIME ZONE 'Asia/Kolkata',
          duration = TO_CHAR((($1::timestamptz AT TIME ZONE 'Asia/Kolkata') - a.punch_in_time), 'HH24:MI'),
          auto_punched_out = TRUE,
          out_address = 'Auto Punch-Out (System)',
          updated_at = $1::timestamptz
        WHERE a.date < ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
          AND a.punch_in_time IS NOT NULL AND a.punch_out_time IS NULL
          AND a.punch_in_time <= ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')
          ${mode === 'midnight' ? `AND (($1::timestamptz AT TIME ZONE 'Asia/Kolkata') - a.punch_in_time) >= INTERVAL '${MIDNIGHT_MINIMUM_HOURS} hours'` : ''}
        RETURNING a.attendance_id
      ) SELECT COUNT(*)::int AS processed, COALESCE(json_agg(attendance_id), '[]') AS ids FROM updated`,
      [runAt]
    );
    const selfAttendance = await client.query(
      `WITH updated AS (
        UPDATE self_attendance_records a SET
          punch_out = $1::timestamptz,
          auto_punched_out = TRUE,
          out_address = 'Auto Punch-Out (System)'
        WHERE a.date < ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
          AND a.punch_in IS NOT NULL AND a.punch_out IS NULL
          AND a.punch_in <= $1::timestamptz
          ${mode === 'midnight' ? `AND ($1::timestamptz - a.punch_in) >= INTERVAL '${MIDNIGHT_MINIMUM_HOURS} hours'` : ''}
        RETURNING a.id
      ) SELECT COUNT(*)::int AS processed, COALESCE(json_agg(id), '[]') AS ids FROM updated`,
      [runAt]
    );
    const regularProcessed = regular.rows[0].processed;
    const selfAttendanceProcessed = selfAttendance.rows[0].processed;
    console.log(`[AutoPunchOut] ${mode} | ${runAt} | Regular: ${regularProcessed} | Self Attendance: ${selfAttendanceProcessed}`);
    logAutoPunchOuts({ regular: regular.rows[0].ids, self: selfAttendance.rows[0].ids });
    return { processed: regularProcessed + selfAttendanceProcessed, regularProcessed, selfAttendanceProcessed, failed: 0 };
  } catch (error) {
    console.error('[AutoPunchOut] Scheduler error:', error.message);
    return { processed: 0, error: error.message };
  } finally {
    if (client) client.release();
  }
}

// One at a time: a night can close thousands of punches, and live requests share this database.
async function logAutoPunchOuts(groups) {
  for (const [kind, ids] of Object.entries(groups))
    for (const recordId of ids) await logAttendance('Automatic punch-out', { kind, recordId, by: { name: 'System' } });
}
module.exports = { runAutoPunchOut };
