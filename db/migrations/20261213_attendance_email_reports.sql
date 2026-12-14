CREATE TABLE IF NOT EXISTS attendance_email_reports (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'MatrixTrack Update',
  recipients JSONB NOT NULL,
  sites JSONB NOT NULL,
  send_time VARCHAR(5) NOT NULL DEFAULT '20:00',
  late_cutoff VARCHAR(5) NOT NULL DEFAULT '10:00',
  include_late BOOLEAN NOT NULL DEFAULT TRUE,
  include_punchout BOOLEAN NOT NULL DEFAULT TRUE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_by INTEGER NOT NULL REFERENCES users(user_id),
  owner_id INTEGER NOT NULL REFERENCES users(user_id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS attendance_email_batches (
  id BIGSERIAL PRIMARY KEY,
  report_id INTEGER NOT NULL REFERENCES attendance_email_reports(id),
  report_date DATE NOT NULL,
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(report_id,report_date)
);
CREATE TABLE IF NOT EXISTS attendance_email_deliveries (
  id BIGSERIAL PRIMARY KEY,
  batch_id BIGINT NOT NULL REFERENCES attendance_email_batches(id),
  recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sending','accepted','failed','unknown')),
  attempted_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  error TEXT,
  message_id TEXT,
  UNIQUE(batch_id,recipient)
);
CREATE INDEX IF NOT EXISTS attendance_email_history ON attendance_email_batches(report_id,report_date DESC);
CREATE TABLE IF NOT EXISTS attendance_email_audit (
  id BIGSERIAL PRIMARY KEY,
  report_id INTEGER REFERENCES attendance_email_reports(id),
  actor_id INTEGER NOT NULL REFERENCES users(user_id),
  action TEXT NOT NULL,
  details JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
