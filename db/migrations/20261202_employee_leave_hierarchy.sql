ALTER TABLE self_attendance_leave_requests DROP CONSTRAINT IF EXISTS self_attendance_leave_requests_leave_type_check;
ALTER TABLE self_attendance_leave_requests ADD CONSTRAINT self_attendance_leave_requests_leave_type_check CHECK(leave_type IN ('MEDICAL','CASUAL','PAID','UNPAID'));
ALTER TABLE self_attendance_leave_requests ADD COLUMN IF NOT EXISTS approval_chain JSONB;
ALTER TABLE self_attendance_leave_requests ADD COLUMN IF NOT EXISTS batch_id UUID;
ALTER TABLE self_attendance_leave_request_logs DROP CONSTRAINT IF EXISTS self_attendance_leave_request_logs_action_check;
ALTER TABLE self_attendance_leave_request_logs ADD CONSTRAINT self_attendance_leave_request_logs_action_check CHECK(action IN ('submitted','approved','rejected','resubmitted','reassigned'));
ALTER TABLE self_attendance_leave_request_logs DROP CONSTRAINT IF EXISTS self_attendance_leave_request_logs_actor_type_check;
ALTER TABLE self_attendance_leave_request_logs ADD CONSTRAINT self_attendance_leave_request_logs_actor_type_check CHECK(actor_type IN ('self_attendance','employee','supervisor','admin','system'));
CREATE TABLE IF NOT EXISTS self_attendance_leave_hierarchies(
 self_attendance_id UUID PRIMARY KEY REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
 steps JSONB NOT NULL CHECK(jsonb_typeof(steps)='array' AND jsonb_array_length(steps)=2),
 updated_by INTEGER REFERENCES users(user_id),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS self_attendance_leave_hierarchy_logs(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),self_attendance_id UUID NOT NULL,
 actor_user_id INTEGER REFERENCES users(user_id),actor_name TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN ('updated','reset')),
 old_values JSONB,new_values JSONB,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS leave_hierarchy_history ON self_attendance_leave_hierarchy_logs(self_attendance_id,created_at DESC);
CREATE INDEX IF NOT EXISTS leave_approval_chain ON self_attendance_leave_requests USING GIN(approval_chain);
INSERT INTO permissions(module,action) SELECT 'self-attendance-leave-hierarchy',a FROM unnest(ARRAY['view','write']) a
WHERE NOT EXISTS(SELECT 1 FROM permissions WHERE module='self-attendance-leave-hierarchy' AND action=a);

-- Upgrade the existing payable-day function without altering attendance facts.
DO $upgrade$ BEGIN
 IF to_regprocedure('self_attendance_is_paid_day(uuid,date)') IS NOT NULL THEN
 EXECUTE $definition$
CREATE OR REPLACE FUNCTION self_attendance_is_paid_day(person UUID, on_date DATE) RETURNS BOOLEAN AS $body$
  SELECT self_attendance_is_week_off(person,on_date)
    OR EXISTS (SELECT 1 FROM self_attendance_records a WHERE a.self_attendance_id=person AND a.date=on_date AND a.punch_in IS NOT NULL)
    OR EXISTS (SELECT 1 FROM self_attendance_leave_requests l WHERE l.self_attendance_id=person AND l.requested_date=on_date AND l.status='approved' AND l.leave_type<>'UNPAID')
    OR EXISTS (SELECT 1 FROM self_attendance_holidays h JOIN self_attendance_employees p ON p.id=person
      WHERE h.holiday_date=on_date AND h.city_id=p.city_id AND (h.zone_id IS NULL OR h.zone_id=p.zone_id)
      AND (h.ward_id IS NULL OR h.ward_id=p.ward_id) AND (h.kothi_id IS NULL OR h.kothi_id=p.kothi_id))
$body$ LANGUAGE sql STABLE;
$definition$;
 END IF;
END $upgrade$;
