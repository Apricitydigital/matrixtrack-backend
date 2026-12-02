-- Existing schedules remain in effect until a Project Head makes their first setup.
CREATE TABLE IF NOT EXISTS self_attendance_week_off_setups (
  self_attendance_id UUID PRIMARY KEY REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES self_attendance_employees(id),
  effective_from DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS self_attendance_week_off_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  self_attendance_id UUID NOT NULL REFERENCES self_attendance_employees(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES self_attendance_employees(id),
  original_date DATE NOT NULL,
  replacement_date DATE NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reviewed_by UUID REFERENCES self_attendance_employees(id),
  review_note TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK(original_date <> replacement_date)
);
CREATE INDEX IF NOT EXISTS self_attendance_week_off_adjustments_lookup
  ON self_attendance_week_off_adjustments(self_attendance_id,original_date,replacement_date);

CREATE OR REPLACE FUNCTION self_attendance_regular_week_off_days_at(person UUID, on_date DATE) RETURNS INTEGER[] AS $$
  SELECT COALESCE((SELECT week_off_days FROM self_attendance_week_off_versions
    WHERE self_attendance_id=person AND effective_from<=on_date ORDER BY effective_from DESC,id DESC LIMIT 1),'{}'::int[])
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION capture_self_attendance_week_off() RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('matrixtrack.merge_replay',true)='on' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.week_off_days IS NOT DISTINCT FROM OLD.week_off_days
    AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
    AND current_setting('matrixtrack.weekly_off_source',true) IS DISTINCT FROM 'project_head' THEN RETURN NEW; END IF;
  INSERT INTO self_attendance_week_off_versions(self_attendance_id,week_off_days,old_days,effective_from,actor_self_attendance_id,actor_user_id,source)
  VALUES(NEW.self_attendance_id,NEW.week_off_days,self_attendance_regular_week_off_days_at(NEW.self_attendance_id,NEW.effective_from),
    NEW.effective_from,NEW.updated_by_self_attendance,NEW.updated_by,
    CASE WHEN current_setting('matrixtrack.weekly_off_source',true)='project_head' THEN 'project_head'
      WHEN NEW.updated_by_self_attendance IS NULL THEN 'admin' ELSE 'coordinator' END);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
-- Resolve the two affected calendar dates without changing the repeating schedule.
CREATE OR REPLACE FUNCTION self_attendance_week_off_days_at(person UUID, on_date DATE) RETURNS INTEGER[] AS $$
  SELECT CASE
    WHEN EXISTS(SELECT 1 FROM self_attendance_week_off_adjustments WHERE self_attendance_id=person AND status='approved' AND original_date=on_date)
      THEN array_remove(self_attendance_regular_week_off_days_at(person,on_date),EXTRACT(DOW FROM on_date)::int)
    WHEN EXISTS(SELECT 1 FROM self_attendance_week_off_adjustments WHERE self_attendance_id=person AND status='approved' AND replacement_date=on_date)
      THEN ARRAY[EXTRACT(DOW FROM on_date)::int]
    ELSE self_attendance_regular_week_off_days_at(person,on_date) END
$$ LANGUAGE sql STABLE;
