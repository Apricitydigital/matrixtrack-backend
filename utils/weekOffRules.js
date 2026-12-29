const DAY_MS = 86400000;

// Regular employees only; Self Attendance uses self_attendance_is_week_off in SQL.
// Returns Map(emp_id as text -> Set of YYYY-MM-DD week-off dates), without employees who have none.
async function regularWeekOffDates(db, empIds, start, end) {
  const offByEmployee = new Map();
  if (!empIds.length) return offByEmployee;
  const { rows: [schema] } = await db.query("SELECT to_regclass('week_off_rules') IS NOT NULL AS has_week_off_rules");
  if (!schema?.has_week_off_rules) return offByEmployee;
  const { rows } = await db.query(
    `SELECT e.emp_id::text AS id, r.week_off_days, r.effective_from::text AS effective_from
     FROM employee e JOIN week_off_rules r ON r.emp_id = e.emp_id OR r.site_id = e.ward_id
     WHERE e.emp_id = ANY($1::int[]) AND r.effective_from <= $2::date
     ORDER BY r.id DESC`,
    [empIds.map(Number), end]
  );
  const rulesByEmployee = new Map();
  for (const rule of rows) {
    if (!rulesByEmployee.has(rule.id)) rulesByEmployee.set(rule.id, []);
    rulesByEmployee.get(rule.id).push(rule);
  }
  for (const [id, rules] of rulesByEmployee) {
    const dates = new Set();
    for (let ms = Date.parse(start); ms <= Date.parse(end); ms += DAY_MS) {
      const day = new Date(ms);
      const date = day.toISOString().slice(0, 10);
      if (rules.find((rule) => rule.effective_from <= date)?.week_off_days.includes(day.getUTCDay())) dates.add(date);
    }
    if (dates.size) offByEmployee.set(id, dates);
  }
  return offByEmployee;
}

module.exports = { regularWeekOffDates };
