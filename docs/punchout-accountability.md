# Punch-out accountability

The mobile Punch-out Follow-up report now supports Notify User and Ask Reason. The admin web page is `/punchout-monitoring` under Self Attendance. Admins require Dashboard view access and retain their existing city scope. Project Heads, Project Managers, HO Coordinators and Heads of Department retain their existing assigned-site access.

Ask Reason is available after more than two eligible attended days with missed manual punch-out. A successful manual punch-out breaks the run. No-punch-in dates, approved self-attendance leave and self-attendance weekly off do not count. Auto-closed shifts count as missed manual punch-outs. An answered request's dates cannot be requested again; another three eligible missed days can create a fresh request. Only one pending reason request is allowed per employee and site. Reminders for overlapping dates have a 24-hour cooldown per Head.

The user sees a persistent modal across authenticated screens. Reasons can be typed or dictated in Hindi/English, edited and submitted. Pending requests survive restart. Drafts are stored locally per request and removed after successful submission. Only the addressed employee can respond. The requesting Head receives an in-app notification and a push attempt, and can mark the submitted reason reviewed. All saved actions, responses, review timestamps, location/name snapshots and push outcomes remain in `punchout_followups`, including after attendance is corrected. Push acceptance is not proof that a person read a notification; acknowledgment is tracked separately.

## Deployment

1. Deploy the backend and run `db/migrations/20261201_punchout_followups.sql` through the normal database migration procedure. The feature also ensures its own schema on first use. Existing weekly-off, leave, site-assignment and attendance schema migrations must already be installed.
2. Deploy the admin web build.
3. Build and distribute a new native mobile release after `npm ci`. The new `expo-speech-recognition` config plugin must run during native prebuild; this change needs a native binary, not only a JavaScript update. Regular employee devices now register separately for follow-up push notifications.
4. Verify on a real phone: deny/allow microphone permission, Hindi and English dictation, edit dictated text, offline submission/retry, restart with a pending request, and Head push receipt. None of these steps changes punch-in/out facts or salary.

No live database changes, push notifications to real users, deployment or store release are part of local automated checks.

## Local checks

Backend: `node --test tests/punchoutAccountability.integration.js tests/punchoutRoutes.test.js tests/autoPunchOutScheduler.test.js tests/selfAttendanceHttpCompatibility.integration.js`

Admin: `npm test -- --watchAll=false --runInBand --runTestsByPath src/pages/PunchoutMonitoring.test.js src/App.test.js` and `npm run build`.

Mobile: `node --test tests/punchoutReasonGate.test.cjs`, `npm run check:android:build`, and `npx expo export --platform android --output-dir <temporary-directory>`.


## Daily auto-close policy (December 2, 2026)

- 00:00 IST: close only open attendance from earlier IST attendance dates with at least **9 elapsed hours**. Exactly nine hours qualifies; nine hours minus one second does not.
- 07:00 IST: close all earlier-date open attendance regardless of elapsed hours. A same-day 06:00 punch stays open. Records older than yesterday are also included for catch-up after downtime.
- Both regular and Self Attendance records retain their attendance date and receive the existing `auto_punched_out` / `Auto Punch-Out (System)` markers. Manual/completed punches, missing punch-ins and future punch timestamps remain untouched. Duration still reflects time until system closure, not verified work/OT.
- Two fixed daily schedules dispatch separate policies; `AUTO_PUNCHOUT_CRON_ENABLED` still disables them and only the primary cron instance registers them. Legacy `AUTO_PUNCHOUT_HOURS` / `AUTO_PUNCHOUT_CRON_EXPR` no longer override these fixed business rules. No per-minute polling or per-employee queries: two batch updates per run, returning aggregate counts.
- Verification: `node --test tests/autoPunchOutScheduler.test.js` uses an isolated PostgreSQL fixture, pinned midnight/morning clocks and a non-IST DB session. It checks the nine-hour boundary, late-night carryover, same-day morning exclusion, manual rows, future timestamps, idempotence and actual scheduler dispatch.
