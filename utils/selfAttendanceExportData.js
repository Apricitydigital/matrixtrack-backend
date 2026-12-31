const { ensureSiteRemarksSchema } = require('./attendanceSiteRemarks');
const { withAttendanceIdentity } = require('./selfAttendanceRecordsIdentity');

function readableAadhaar(value) {
  if (!value) return '';
  if (/^\d{12}$/.test(String(value))) return String(value);
  try {
    const { decryptAadhar } = require('./encryption');
    return decryptAadhar(value);
  } catch (_) {
    return '';
  }
}

// Only IDs from the already scoped report page may be passed here.
async function enrichSelfAttendanceExport(pool, rows, start, end) {
  if (!rows.length) return rows;
  await ensureSiteRemarksSchema(pool);
  const ids = rows.map((row) => row.self_attendance_id || row.professional_id);
  const params = [ids, start, end];
  const result = await pool.query(
    withAttendanceIdentity(
      `SELECT pe.id, pe.aadhar_number,
        COALESCE(
          NULLIF(roles.designation, ''),
          pe_des.designation_name,
          to_jsonb(pe)->>'designation_name',
          to_jsonb(pe)->>'designation',
          'Self Attendance'
        ) AS designation,
        COALESCE(jsonb_agg(jsonb_build_object(
          'date', d.day::date::text,
          'punch_in', pa.punch_in,
          'punch_out', pa.punch_out,
          'attempted_punch_in', pa.attempted_punch_in,
          'punch_approval_status', pa.punch_approval_status,
          'hours_worked', CASE WHEN pa.punch_in IS NOT NULL AND pa.punch_out IS NOT NULL THEN EXTRACT(EPOCH FROM (pa.punch_out - pa.punch_in)) / 3600 END,
          'auto_punched_out', pa.auto_punched_out,
          'leave_type', lr.leave_type,
          'leave_status', lr.status,
          'half_day', self_attendance_half_day(pe.id, d.day::date),
          'is_weekly_off', self_attendance_is_week_off(pe.id, d.day::date),
          'holiday_name', (
            SELECT string_agg(h.holiday_name, ', ' ORDER BY h.holiday_name)
            FROM self_attendance_holidays h
            WHERE h.holiday_date = d.day::date
              AND h.city_id = pe.city_id
              AND (h.zone_id IS NULL OR h.zone_id = pe.zone_id)
              AND (h.ward_id IS NULL OR h.ward_id = pe.ward_id)
              AND (h.kothi_id IS NULL OR h.kothi_id = pe.kothi_id)
          ),
          'remark', r.remark,
          'remark_by', u.name
        ) ORDER BY d.day), '[]'::jsonb) AS daily_attendance
      FROM self_attendance_employees pe
      LEFT JOIN designation pe_des ON pe_des.designation_id = NULLIF(to_jsonb(pe)->>'designation_id', '')::int
      LEFT JOIN LATERAL (
        SELECT string_agg(DISTINCT des.designation_name, ', ' ORDER BY des.designation_name) AS designation
        FROM self_attendance_designation_assignments da
        JOIN designation des ON des.designation_id = da.designation_id
        WHERE da.self_attendance_id = pe.id
      ) roles ON true
      CROSS JOIN generate_series($2::date, $3::date, INTERVAL '1 day') d(day)
      LEFT JOIN self_attendance_records pa ON pa.self_attendance_id = pe.id AND pa.date = d.day::date
      LEFT JOIN LATERAL (
        SELECT l.leave_type, l.status
        FROM self_attendance_leave_requests l
        WHERE l.self_attendance_id = pe.id AND l.requested_date = d.day::date
        ORDER BY CASE l.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, l.reviewed_at DESC NULLS LAST, l.requested_at DESC NULLS LAST, l.id DESC
        LIMIT 1
      ) lr ON true
      LEFT JOIN attendance_site_remarks r ON r.employee_kind = 'self' AND r.employee_id = pe.id::text AND r.attendance_date = d.day::date
      LEFT JOIN users u ON u.user_id = r.updated_by
      WHERE pe.id = ANY($1::uuid[])
      GROUP BY pe.id, pe.aadhar_number, pe_des.designation_name, roles.designation, to_jsonb(pe)`,
      params
    ),
    params
  );

  const details = new Map(result.rows.map((row) => [String(row.id), row]));
  return rows.map((row) => {
    const extra = details.get(String(row.self_attendance_id || row.professional_id)) || {};
    return {
      ...row,
      designation: extra.designation || 'Self Attendance',
      aadhaar_number: readableAadhaar(extra.aadhar_number),
      daily_attendance: extra.daily_attendance || [],
    };
  });
}

module.exports = { enrichSelfAttendanceExport, readableAadhaar };
