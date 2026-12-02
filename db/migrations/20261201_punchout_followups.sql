CREATE TABLE IF NOT EXISTS punchout_followups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID NOT NULL,
  actor_name TEXT NOT NULL,
  employee_kind TEXT NOT NULL CHECK (employee_kind IN ('regular','self_attendance')),
  employee_id TEXT NOT NULL,
  employee_name TEXT NOT NULL,
  emp_code TEXT,
  site_id INTEGER NOT NULL,
  site_name TEXT,
  zone_id INTEGER,
  zone_name TEXT,
  city_id INTEGER,
  city_name TEXT,
  action TEXT NOT NULL CHECK (action IN ('notify','ask_reason')),
  dates DATE[] NOT NULL CHECK (cardinality(dates)>0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ,
  reason TEXT CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 2000),
  submitted_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ,
  push_result JSONB NOT NULL DEFAULT '{"status":"queued"}',
  response_push_result JSONB,
  CHECK ((reason IS NULL) = (submitted_at IS NULL)),
  CHECK (reviewed_at IS NULL OR submitted_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS punchout_followups_employee ON punchout_followups(employee_kind,employee_id,created_at DESC);
CREATE INDEX IF NOT EXISTS punchout_followups_site ON punchout_followups(site_id,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS punchout_followups_pending ON punchout_followups(employee_kind,employee_id,site_id)
  WHERE action='ask_reason' AND submitted_at IS NULL;
CREATE TABLE IF NOT EXISTS punchout_regular_push_tokens (
  expo_push_token VARCHAR(255) PRIMARY KEY,
  emp_id INTEGER NOT NULL REFERENCES employee(emp_id) ON DELETE CASCADE,
  push_provider TEXT NOT NULL,
  platform_endpoint_arn TEXT,
  platform TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
