ALTER TABLE site_attendance_reminder_settings ADD COLUMN IF NOT EXISTS message_settings JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE site_attendance_reminder_deliveries ADD COLUMN IF NOT EXISTS message_id TEXT;
CREATE TABLE IF NOT EXISTS site_attendance_reminder_batches (
  site_id INTEGER NOT NULL REFERENCES wards(ward_id) ON DELETE CASCADE,
  reminder_date DATE NOT NULL,
  reminder_type TEXT NOT NULL CHECK(reminder_type IN ('punch-in','punch-out')),
  message_config JSONB NOT NULL,
  message_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('random','fixed')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY(site_id,reminder_date,reminder_type)
);
