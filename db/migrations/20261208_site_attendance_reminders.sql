CREATE TABLE IF NOT EXISTS site_attendance_reminder_settings (
  site_id INTEGER PRIMARY KEY REFERENCES wards(ward_id) ON DELETE CASCADE,
  punch_in_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  punch_in_time TIME NOT NULL DEFAULT '09:30',
  punch_out_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  punch_out_time TIME NOT NULL DEFAULT '18:40',
  updated_by INTEGER REFERENCES users(user_id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS site_attendance_reminder_logs (
  id BIGSERIAL PRIMARY KEY,
  site_id INTEGER NOT NULL REFERENCES wards(ward_id) ON DELETE CASCADE,
  actor_user_id INTEGER REFERENCES users(user_id),
  action TEXT NOT NULL,
  details JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS site_attendance_reminder_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id INTEGER NOT NULL REFERENCES wards(ward_id) ON DELETE CASCADE,
  employee_kind TEXT NOT NULL CHECK(employee_kind IN ('self_attendance','regular')),
  employee_id TEXT NOT NULL,
  reminder_date DATE NOT NULL,
  reminder_type TEXT NOT NULL CHECK(reminder_type IN ('punch-in','punch-out')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  manually_triggered BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempted_at TIMESTAMPTZ,
  UNIQUE(site_id,employee_kind,employee_id,reminder_date,reminder_type)
);
CREATE INDEX IF NOT EXISTS site_attendance_reminder_queue ON site_attendance_reminder_deliveries(status,created_at);
