-- Week offs set by an admin for a whole site or for one employee of either type.
-- Rows are only ever added: the latest row that has started is the one in force.
CREATE TABLE IF NOT EXISTS week_off_rules (
  id BIGSERIAL PRIMARY KEY,
  site_id INTEGER REFERENCES wards(ward_id) ON DELETE CASCADE,
  emp_id INTEGER REFERENCES employee(emp_id) ON DELETE CASCADE,
  self_attendance_id UUID REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
  week_off_days INTEGER[] NOT NULL CHECK (week_off_days <@ ARRAY[0,1,2,3,4,5,6]),
  effective_from DATE NOT NULL,
  set_by INTEGER REFERENCES users(user_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (num_nonnulls(site_id, emp_id, self_attendance_id) = 1)
);
CREATE INDEX IF NOT EXISTS week_off_rules_site ON week_off_rules(site_id, id DESC) WHERE site_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS week_off_rules_emp ON week_off_rules(emp_id, id DESC) WHERE emp_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS week_off_rules_self ON week_off_rules(self_attendance_id, id DESC) WHERE self_attendance_id IS NOT NULL;

-- Self Attendance also has personal schedules from the app and leave allocation.
-- Whichever was saved last applies; with no rule the result is the same as before.
-- An empty personal schedule means nothing was chosen (registration approval always
-- saves one), so it never replaces a rule.
CREATE OR REPLACE FUNCTION self_attendance_regular_week_off_days_at(person UUID, on_date DATE) RETURNS INTEGER[] AS $$
  SELECT COALESCE((SELECT week_off_days FROM (
    (SELECT week_off_days, created_at, 1 AS source FROM self_attendance_week_off_versions
      WHERE self_attendance_id=person AND effective_from<=on_date ORDER BY effective_from DESC, id DESC LIMIT 1)
    UNION ALL
    (SELECT week_off_days, created_at, 2 FROM week_off_rules
      WHERE (self_attendance_id=person OR site_id=(SELECT kothi_id FROM self_attendance_employees WHERE id=person))
        AND effective_from<=on_date ORDER BY id DESC LIMIT 1)
  ) candidates ORDER BY source=1 AND cardinality(week_off_days)=0, created_at DESC, source DESC LIMIT 1), '{}'::int[])
$$ LANGUAGE sql STABLE;
