# MatrixTrack Update

Super Admin → Reports → **MatrixTrack Update** (`/attendance-email-reports`).

Create a named report, enter up to 30 recipient email addresses and select sites. Each site can cover its whole active workforce (new eligible employees are included automatically) or a fixed employee selection. Regular and Self Attendance are supported; mirrored regular identities and reviewed attendance aliases follow existing identity handling. Recipients receive separate emails and do not see one another's email addresses.

Defaults: **MatrixTrack Update**, daily **20:00 IST**, late arrival strictly after **10:00 IST**, both report sections selected. New reports are paused until explicitly enabled. Saving configuration and live preview do not send mail. **Send now** is an explicit send, including for a paused report.

## Attendance meaning

- The report covers today's IST attendance date as of the generation time.
- Only accepted punch-ins up to that instant count. Regular wall-clock timestamps and Self Attendance timestamps are converted explicitly, independently of database/server timezone.
- Exactly 10:00:00 is on time; 10:00:01 is late.
- An open punch is **punch-out pending**, including an ongoing/night duty. There is no final missed-shift conclusion without a configured shift schedule.
- A system auto-closed punch is **manual punch-out missed (auto-closed)**. Legacy auto-close address markers are supported.
- No punch-in (including leave/off/holiday without attendance) is not counted as missing punch-out.
- Each covered employee is counted once across sites. Counts across sections can overlap. Attendance's recorded site takes precedence over current posting for punches; current posting is used when no accepted attendance exists today.
- The email contains summary counts and the matching exceptions, rather than every attendance record. Zero-exception updates are also sent. When late arrivals are enabled and the late count is zero, the report says “Nobody is late.”
- Prior-month blocked attendance follows existing report visibility. Preview never modifies attendance.

## Backend setup and deployment

This feature is in MatrixTrack's `attendease-backend` and `MatrixTrack-Frontend-` repositories. No mobile release is required.

Use the existing server-only mail environment variables:

```dotenv
EMAIL_USER=your-smtp-account
EMAIL_PASS=your-smtp-password-or-app-password
EMAIL_FROM=MatrixTrack <your-sender@example.com>
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
ATTENDANCE_EMAIL_CRON_ENABLED=true
```

Use the actual provider's SMTP settings. Credentials stay on the backend. SMTP configuration presence is not proof of provider acceptance or inbox delivery. SMTP connection/greeting timeouts are 15 seconds and socket timeout is 30 seconds.

Deploy backend and frontend through the normal MatrixTrack release process, restart the existing backend process with its updated environment, open the page as the configured Super Admin, save a paused report, preview coverage, and use **Send now** for an intentionally selected recipient. Review history before enabling the schedule.

The idempotent `db/migrations/20261213_attendance_email_reports.sql` is initialized under a transaction/advisory lock when the feature is first used or the minute scheduler runs. It creates only report configuration, immutable batches, per-recipient delivery history, and configuration/send audit tables. Existing attendance records are not rewritten. The startup scheduler begins after the application's existing database startup succeeds. Disable this scheduler with `ATTENDANCE_EMAIL_CRON_ENABLED=false` if required.

## Dispatch and history

The primary backend cron checks enabled reports each minute in IST. A one-hour same-day recovery window handles short restarts; missed days are not backfilled. A database advisory lock serializes concurrent dispatches across processes. The report owner's current Super Admin authorization and city scope are checked for scheduled sends; saving transfers report ownership to the acting Super Admin while preserving the original creator and audit history.

The first manual or scheduled dispatch freezes that day's report snapshot and recipient list. Configuration changes apply to the next report. A unique report/date batch and batch/recipient key prevent repeated daily sends. Removed recipients are not sent a remaining queued email. A paused report stops remaining scheduled dispatches. Previously accepted emails cannot be recalled.

History displays up to the latest 300 recipient records, with report date, recipient, attempt/acceptance times, status, and the actual report snapshot. Historical snapshots are also restricted by their original site scope.

- **queued**: frozen, not yet attempted.
- **sending**: attempt recorded before SMTP I/O.
- **accepted**: SMTP provider accepted the recipient; inbox delivery is not confirmed.
- **failed**: explicit provider rejection, or recipient removed before dispatch.
- **unknown**: provider acceptance is uncertain (for example a network timeout or interrupted process). A `sending` record older than 15 minutes is marked unknown on a later dispatch.

Failed/unknown sends are not automatically retried, including with Send now, because an uncertain attempt could already have delivered. Check provider logs before any operational resend. This intentionally favors avoiding duplicate attendance emails. Outbound SMTP is not transactionally atomic with PostgreSQL.

## Local checks

```powershell
# Backend: isolated PostgreSQL with fake SMTP; no production writes or real mail
node --test tests/attendanceEmailReports.integration.js tests/startupDatabase.test.js tests/selfAttendanceRecordsIdentity.test.js

# Frontend
npm.cmd test -- --watchAll=false --runInBand --runTestsByPath src/pages/AttendanceEmailReports.test.js src/components/Sidebar.test.js src/App.test.js
npm.cmd run build
```
