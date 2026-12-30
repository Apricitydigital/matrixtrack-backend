const { readableAadhaar } = require('./selfAttendanceExportData');
const { regularWeekOffDates } = require('./weekOffRules');

const isoDate = (displayOrIso) => {
  const s = String(displayOrIso || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{2}-\d{2}-\d{4}$/.test(s)) {
    const [d, m, y] = s.split('-');
    return `${y}-${m}-${d}`;
  }
  return s.slice(0, 10);
};

async function inspectOptionalSchema(pool) {
  const { rows } = await pool.query(`
    SELECT
      to_regclass('attendance_site_remarks') IS NOT NULL AS has_remarks,
      to_regclass('self_attendance_holidays') IS NOT NULL AS has_holidays,
      EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'self_attendance_is_week_off') AS has_week_off_fn,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'employee' AND column_name = 'aadhar_no') AS has_reg_aadhar,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'self_attendance_employees' AND column_name = 'aadhar_number') AS has_self_aadhar
  `);
  return rows[0] || {};
}

async function enrichCombinedAttendanceResult(pool, result, { start, end }) {
  const employees = result?.employees || [];
  const records = result?.records || [];
  if (!employees.length && !records.length) return result;

  const caps = await inspectOptionalSchema(pool).catch(() => ({}));
  const regIds = [...new Set(employees.filter((e) => e.employee_kind === 'regular').map((e) => String(e.source_employee_id || e.emp_id)))];
  const selfIds = [...new Set(employees.filter((e) => e.employee_kind === 'self_attendance').map((e) => String(e.source_employee_id)))];

  const aadhaarMap = new Map();
  if (caps.has_reg_aadhar && regIds.length) {
    const { rows } = await pool.query(
      'SELECT emp_id::text AS id, aadhar_no FROM employee WHERE emp_id::text = ANY($1::text[])',
      [regIds]
    );
    rows.forEach((r) => aadhaarMap.set(`regular:${r.id}`, readableAadhaar(r.aadhar_no)));
  }
  if (caps.has_self_aadhar && selfIds.length) {
    const { rows } = await pool.query(
      'SELECT id::text AS id, aadhar_number FROM self_attendance_employees WHERE id::text = ANY($1::text[])',
      [selfIds]
    );
    rows.forEach((r) => aadhaarMap.set(`self_attendance:${r.id}`, readableAadhaar(r.aadhar_number)));
  }

  const remarksByEmployee = new Map();
  const remarkByKey = new Map();
  if (caps.has_remarks && (regIds.length || selfIds.length)) {
    const { rows } = await pool.query(
      `SELECT r.employee_kind, r.employee_id, r.attendance_date::text AS date, r.remark, u.name AS remark_by
       FROM attendance_site_remarks r
       LEFT JOIN users u ON u.user_id = r.updated_by
       WHERE r.attendance_date BETWEEN $1::date AND $2::date
         AND ((r.employee_kind = 'regular' AND r.employee_id = ANY($3::text[]))
           OR (r.employee_kind = 'self' AND r.employee_id = ANY($4::text[])))
       ORDER BY r.attendance_date`,
      [start, end, regIds, selfIds]
    );
    for (const r of rows) {
      const kind = r.employee_kind === 'self' ? 'self_attendance' : 'regular';
      const empKey = `${kind}:${r.employee_id}`;
      remarkByKey.set(`${empKey}:${r.date}`, { remark: r.remark, remark_by: r.remark_by || '' });
      if (!remarksByEmployee.has(empKey)) remarksByEmployee.set(empKey, []);
      if (r.remark) {
        remarksByEmployee.get(empKey).push({ date: r.date, remark: r.remark, remark_by: r.remark_by || '' });
      }
    }
  }

  const selfCalendarMap = new Map();
  if ((caps.has_week_off_fn || caps.has_holidays) && selfIds.length) {
    const weekOffExpr = caps.has_week_off_fn ? 'self_attendance_is_week_off(pe.id, d.day::date)' : 'false';
    const holidayExpr = caps.has_holidays
      ? `(SELECT string_agg(h.holiday_name, ', ' ORDER BY h.holiday_name)
          FROM self_attendance_holidays h
          WHERE h.holiday_date = d.day::date
            AND h.city_id = pe.city_id
            AND (h.zone_id IS NULL OR h.zone_id = pe.zone_id)
            AND (h.ward_id IS NULL OR h.ward_id = pe.ward_id)
            AND (h.kothi_id IS NULL OR h.kothi_id = pe.kothi_id))`
      : 'NULL::text';
    const { rows } = await pool.query(
      `SELECT pe.id::text AS id, d.day::date::text AS date,
        ${weekOffExpr} AS is_weekly_off,
        ${holidayExpr} AS holiday_name
       FROM self_attendance_employees pe
       CROSS JOIN generate_series($2::date, $3::date, INTERVAL '1 day') d(day)
       WHERE pe.id::text = ANY($1::text[])`,
      [selfIds, start, end]
    );
    for (const r of rows) {
      const empKey = `self_attendance:${r.id}`;
      if (!selfCalendarMap.has(empKey)) selfCalendarMap.set(empKey, {});
      selfCalendarMap.get(empKey)[r.date] = {
        is_weekly_off: Boolean(r.is_weekly_off),
        holiday_name: r.holiday_name || '',
      };
    }
  }

  // Regular staff have no holiday calendar, so their entries hold week-off days only.
  const regularCalendarMap = new Map();
  for (const [id, dates] of await regularWeekOffDates(pool, regIds, start, end)) {
    regularCalendarMap.set(`regular:${id}`, Object.fromEntries([...dates].map((date) => [date, { is_weekly_off: true, holiday_name: '' }])));
  }

  const enrichedEmployees = employees.map((emp) => {
    const empKey = `${emp.employee_kind}:${emp.source_employee_id || emp.emp_id}`;
    return {
      ...emp,
      ...(aadhaarMap.has(empKey) ? { aadhaar_number: aadhaarMap.get(empKey) } : {}),
      ...(remarksByEmployee.has(empKey) ? { site_remarks: remarksByEmployee.get(empKey) } : {}),
      ...(selfCalendarMap.has(empKey) ? { calendar_days: selfCalendarMap.get(empKey) } : {}),
      ...(regularCalendarMap.has(empKey) ? { calendar_days: regularCalendarMap.get(empKey) } : {}),
    };
  });

  const enrichedRecords = records.map((rec) => {
    const empKey = `${rec.employee_kind}:${rec.source_employee_id || rec.emp_id}`;
    const dateKey = isoDate(rec.date);
    const remarkInfo = remarkByKey.get(`${empKey}:${dateKey}`);
    const calInfo = selfCalendarMap.get(empKey)?.[dateKey];
    const leaveCode = String(rec.leave_type || '').toUpperCase();
    return {
      ...rec,
      ...(aadhaarMap.has(empKey) ? { aadhaar_number: aadhaarMap.get(empKey) } : {}),
      ...(remarkInfo ? { remark: remarkInfo.remark, remark_by: remarkInfo.remark_by } : {}),
      ...(calInfo
        ? { is_weekly_off: calInfo.is_weekly_off, holiday_name: calInfo.holiday_name }
        : leaveCode === 'WEEKLY_OFF' || leaveCode === 'WO'
        ? { is_weekly_off: true }
        : leaveCode === 'HOLIDAY' || leaveCode === 'H'
        ? { holiday_name: 'Holiday' }
        : {}),
    };
  });

  return { ...result, employees: enrichedEmployees, records: enrichedRecords };
}

module.exports = { enrichCombinedAttendanceResult };
