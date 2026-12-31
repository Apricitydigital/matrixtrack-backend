-- Half-day requests are kept apart from leave: approved leave means a full day off everywhere else.
CREATE TABLE IF NOT EXISTS self_attendance_half_days (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  self_attendance_id UUID NOT NULL REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
  requested_date DATE NOT NULL,
  half TEXT NOT NULL CHECK (half IN ('first','second')), -- the half the employee works
  at_time TIME NOT NULL, -- first: leaving time, second: arrival time
  reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  approval_stage TEXT NOT NULL,
  approval_route TEXT NOT NULL,
  approval_chain JSONB NOT NULL,
  batch_id UUID NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  auto_rejected_at TIMESTAMPTZ
);
-- Rejected and cancelled requests stay as history, so only open ones block the date.
CREATE UNIQUE INDEX IF NOT EXISTS self_attendance_half_days_open ON self_attendance_half_days(self_attendance_id,requested_date) WHERE status IN ('pending','approved');
CREATE INDEX IF NOT EXISTS self_attendance_half_days_status ON self_attendance_half_days(status,requested_date DESC);
CREATE INDEX IF NOT EXISTS self_attendance_half_days_chain ON self_attendance_half_days USING GIN(approval_chain);

-- The half worked on an approved half day, otherwise NULL.
CREATE OR REPLACE FUNCTION self_attendance_half_day(person UUID, on_date DATE) RETURNS TEXT AS $$
  SELECT half FROM self_attendance_half_days WHERE self_attendance_id=person AND requested_date=on_date AND status='approved'
$$ LANGUAGE sql STABLE;
