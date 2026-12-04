CREATE TABLE IF NOT EXISTS attendance_site_remarks (
  employee_kind TEXT NOT NULL CHECK (employee_kind IN ('regular','self')),
  employee_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  remark TEXT NOT NULL DEFAULT '' CHECK (length(remark) <= 2000),
  updated_by INTEGER NOT NULL REFERENCES users(user_id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (employee_kind, employee_id, attendance_date)
);
CREATE TABLE IF NOT EXISTS attendance_site_remark_history (
  id BIGSERIAL PRIMARY KEY,
  employee_kind TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  attendance_date DATE NOT NULL,
  old_remark TEXT,
  new_remark TEXT NOT NULL,
  actor_id INTEGER NOT NULL REFERENCES users(user_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
