CREATE TABLE IF NOT EXISTS employee_registration_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by UUID NOT NULL REFERENCES self_attendance_employees(id),
  request_key UUID NOT NULL,
  name VARCHAR(100) NOT NULL,
  emp_code VARCHAR(50) NOT NULL,
  aadhar_no TEXT NOT NULL CHECK (aadhar_no ~ '^[0-9]{12}$'),
  phone TEXT,
  no_personal_phone BOOLEAN NOT NULL DEFAULT FALSE,
  ward_id INTEGER NOT NULL REFERENCES wards(ward_id),
  designation_id INTEGER NOT NULL REFERENCES designation(designation_id),
  aadhar_key TEXT NOT NULL,
  aadhar_mime TEXT NOT NULL,
  aadhar_filename TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  employee_id INTEGER REFERENCES employee(emp_id),
  reviewed_by INTEGER REFERENCES users(user_id),
  review_note TEXT CHECK (length(review_note) <= 2000),
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(submitted_by,request_key),
  CHECK ((no_personal_phone AND phone IS NULL) OR (NOT no_personal_phone AND phone IS NOT NULL AND phone ~ '^[0-9]{10}$')),
  CHECK ((status='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL AND employee_id IS NULL)
    OR (status='rejected' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND employee_id IS NULL)
    OR (status='approved' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND employee_id IS NOT NULL))
);
-- Existing requests keep their original admin review path.
ALTER TABLE employee_registration_requests
  ADD COLUMN IF NOT EXISTS uan TEXT CHECK (uan ~ '^[0-9]{12}$'),
  ADD COLUMN IF NOT EXISTS no_uan BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ho_returned_by UUID REFERENCES self_attendance_employees(id),
  ADD COLUMN IF NOT EXISTS ho_returned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS correction_reason TEXT,
  ADD COLUMN IF NOT EXISTS ho_verified_by UUID REFERENCES self_attendance_employees(id),
  ADD COLUMN IF NOT EXISTS ho_verified_at TIMESTAMPTZ;
ALTER TABLE employee ADD COLUMN IF NOT EXISTS uan TEXT CHECK (uan ~ '^[0-9]{12}$');
CREATE UNIQUE INDEX IF NOT EXISTS employee_unique_uan ON employee(uan) WHERE uan IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS employee_registration_pending_uan
  ON employee_registration_requests(uan) WHERE status='pending' AND uan IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS employee_registration_pending_code
  ON employee_registration_requests(lower(trim(emp_code))) WHERE status='pending';
CREATE UNIQUE INDEX IF NOT EXISTS employee_registration_pending_aadhar
  ON employee_registration_requests(aadhar_no) WHERE status='pending';
CREATE UNIQUE INDEX IF NOT EXISTS employee_registration_pending_phone
  ON employee_registration_requests(phone) WHERE status='pending' AND phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS employee_registration_review_queue ON employee_registration_requests(ward_id,status,created_at);
INSERT INTO permissions(module,action)
SELECT 'employee-registration-requests',candidate FROM unnest(ARRAY['view','write']) candidate
WHERE NOT EXISTS(SELECT 1 FROM permissions p WHERE p.module='employee-registration-requests' AND p.action=candidate);
