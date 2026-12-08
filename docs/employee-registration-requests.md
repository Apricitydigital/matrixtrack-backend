# Employee registration requests

MatrixTrack only. Mobile Self Attendance → Workspace → Employee Registration is available to active users assigned the `Project Head / Site Head` designation. Site choices come from their current `self_attendance_site_access`. City/Zone/Ward and Department/Designation relationships are validated on the server.

Required: Name, Emp Code, 12 digit Aadhar, Aadhar Card photo/document, 10 digit Phone or No personal phone, City, Zone, Ward (physical site), Department and Designation. JPG/PNG/WebP/PDF up to 15 MB. Documents use the existing private S3 bucket and `aadhar/registration-requests/` prefix; the reviewer receives a scoped 5 minute signed URL.

Web → Employee Management → Employee Registration Requests. Grant `employee-registration-requests:view` for reading and `:write` for approval/rejection (Admin Management module key `employee_registration_requests`). Super Admin retains existing access. All reads, document previews and decisions intersect permission cities, assigned zones and sites. Rejection requires a reason. Request details retain submitting/reviewing identities, time and note.

Pending and rejected requests have no `employee` entry. Approve atomically creates the regular employee, copies the Aadhar document reference, links `employee_id`, and stores the decision. Existing Workforce sees the employee on its next normal fetch/refresh. Face remains unregistered; use the existing Supervisor Attendance face registration, then individual/group punch. No self attendance login/profile is created for the worker.

Submission references make network retries idempotent. Approval locks and rechecks pending status and duplicate code/Aadhar/phone; an employee created elsewhere blocks approval. Existing normal registration/import remains available. A rejected identity can be submitted again with a fresh reference. Historical requests retain documents and reviews.

Release backend migration `20261208_employee_registration_requests.sql` (wired into startup), web bundle and mobile app together. Existing bucket permissions must allow PutObject/GetObject/DeleteObject for the new prefix. No live database migration or deployment is part of local verification.

Offline verification: `node --test tests/employeeRegistrationRequests.integration.js tests/supervisorAttendance.integration.js` and frontend `npm test -- --watchAll=false --runInBand EmployeeRegistrationRequests.test.js`.
