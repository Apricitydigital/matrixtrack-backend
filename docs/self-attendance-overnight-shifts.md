# Open Self Attendance shifts after midnight

Home status now carries an accepted, still-open previous-day punch until 07:00 IST, keeping the actual punch-in and attendance date. The response includes `current_date` and `is_overnight_shift`; existing clients already use the returned punch timestamp for their timer and Punch Out action. Current-day records with a real punch take precedence. Pending/rejected attempts, completed records, older dates and future timestamps are not treated as an active overnight shift.

Manual punch-out locates that same open shift on the server, performs the existing block/geofence/liveness/face checks, then rechecks its ID under the profile lock before updating only that record. The response includes `attendance_date`. A new punch-in cannot start while an eligible earlier shift is still open. A scheduler/manual close during verification cannot be overwritten. Leave validation uses the original shift date so today's leave does not prohibit finishing yesterday's shift on the server.

The scheduler policy is unchanged: midnight auto-close requires nine elapsed hours; the 07:00 catch-up closes previous-date open records. There is no data rewrite or migration for this fix.

Verify with `node --test tests/selfAttendanceOvernightShift.integration.js tests/autoPunchOutScheduler.test.js tests/selfAttendanceRecordsBlock.integration.js tests/selfAttendancePunchCutoff.integration.js`. These exercise the actual controllers and SQL in isolated PostgreSQL, including 23:35 → 00:05, manual close, duplicate prevention, security checks, concurrent closure, 07:00/current-day behavior and year rollover. Deployment and real-device verification are separate from these tests.
