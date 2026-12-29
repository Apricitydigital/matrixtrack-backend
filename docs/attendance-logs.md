# Attendance logs

Every saved attendance action writes one JSON file to the audit log bucket (`AWS_LOGS_S3_BUCKET`), next to the admin activity logs. No database migration is needed.

- **Logged:** punch in, mid-shift punch in, punch out, automatic punch-out, late punch-in request, late punch-in allowed or rejected, Present/Half Day/Absent marking, field staff leave marked or removed, and partner API changes and deletions.
- **Not logged:** refused or repeated attempts, account merges, and Self Attendance leave requests (they have `self_attendance_leave_request_logs`).
- **Each log holds:** time, action, who marked it, employee, code, staff type, site, attendance date and punch times. Photos and GPS are left out.
- **Path:** `audit-logs/<database host>/attendance/<India date>/<time>_<site id>_<code and name>_<random>.json`. It is a separate folder because the Activity Logs page reads at most 1,000 files a day from its own.
- **Writing:** call `logAttendance()` from `utils/attendanceLogger.js` after the attendance is committed. It runs in the background and never fails the punch. New code that writes attendance must call it too.
- **If S3 is not reachable:** the file is saved under `logs/audit/` on that server, as for activity logs. It is not copied to S3 later.
- **Reading:** dashboard > Reports > Attendance Logs, or `GET /api/admin/attendance-logs?date=YYYY-MM-DD&search=`. Needs an admin with the `activity-logs` view permission, and shows only their cities, zones and sites. Returns the latest 200 matches.

Nothing deletes old logs. Set an S3 lifecycle rule on the `attendance/` folder if they should expire.
