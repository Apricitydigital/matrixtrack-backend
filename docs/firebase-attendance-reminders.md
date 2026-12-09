# Google Firebase attendance reminders

MatrixTrack Android push uses Google FCM HTTP v1 directly. No AWS SNS platform
application, ARN or Expo push server is needed for Android. Existing iOS builds
continue using Expo/APNs; Android FCM tokens are not Apple push tokens.

## Share project matrixtrack20 while keeping products separate

The requested Firebase project is **matrixtrack20**:
https://console.firebase.google.com/project/matrixtrack20/settings/general

The supplied screenshot registers Android package `com.apricity.matrixtrack20`,
which belongs to MatrixTrack 2.0. MatrixTrack's existing package is
`com.apricitydigital.attendeaseApp`. In the same Firebase project, choose **Add
app > Android**, register that exact MatrixTrack package, use nickname
**MatrixTrack**, and download its `google-services.json`.

Place the matching download at **both**:

- `attendease-app/google-services.json`
- `attendease-app/android/app/google-services.json` when a native directory exists.

Do not replace the MatrixTrack 2.0 application's file. The current checkout still
contains the older `attendeaseapp-3ac8c` configuration until the correct new
download is supplied. A screenshot is not an app configuration file. The Expo
config rejects a file without MatrixTrack's package and rejects conflicting
root/native configurations. Set `MATRIXTRACK_FIREBASE_PROJECT_ID=matrixtrack20`
in the Android build environment to enforce the requested project too.

MatrixTrack creates **MatrixTrack Attendance** (`matrixtrack-attendance`) and
**MatrixTrack Updates** (`matrixtrack-general`) Android channels. The app's
default channel is `matrixtrack-general`; attendance messages explicitly use the
attendance channel. Payloads carry `product: matrixtrack`, a namespaced tag,
and FCM `restricted_package_name: com.apricitydigital.attendeaseApp`. Tokens are
loaded only from MatrixTrack's own database registration tables, with no shared
topics or project-wide broadcasts. MatrixTrack 2.0 code/configuration is untouched.

Channels organize notifications within an app; the separate app registration,
device-token tables and package restriction keep the two products' deliveries
separate. Merely changing a channel ID does not move tokens between apps.

## Backend credentials

1. Open Project settings > Cloud Messaging. Ensure **Firebase Cloud Messaging
   API (V1)** is enabled for this project.
2. Open Project settings > Service accounts > Firebase Admin SDK > Generate new
   private key. Keep this JSON on the backend only. It must belong to the same
   project as the installed app's `google-services.json`.
3. Put it outside the repository, for example
   `/etc/matrixtrack/firebase-service-account.json` on the backend host. Allow
   only the backend service user to read it.
4. Add this to **attendease-backend/.env**, or the hosting service environment:

   ```dotenv
   MATRIXTRACK_GOOGLE_APPLICATION_CREDENTIALS=/etc/matrixtrack/firebase-service-account.json
   MATRIXTRACK_FIREBASE_PROJECT_ID=matrixtrack20
   SELF_ATTENDANCE_REMINDER_CRON_ENABLED=true
   ```

   On Windows use the actual absolute path with forward slashes. For a host that
   cannot mount a secret file, set `MATRIXTRACK_FIREBASE_SERVICE_ACCOUNT_JSON` to the complete
   JSON as a secret environment variable instead. Use one credential mechanism.
   A Firebase console URL or `google-services.json` is not a backend credential.
   Do not put the service account in the frontend `.env`, mobile app, or Git.
   MatrixTrack-specific credential variables take precedence over legacy generic
   variables (`GOOGLE_APPLICATION_CREDENTIALS` / `FIREBASE_SERVICE_ACCOUNT_JSON`).
   The private key shown in a screenshot should be rotated by the project owner;
   do not copy that exposed key into source or re-use the screenshot as a secret.
5. Restart the backend. The backend obtains and caches short-lived OAuth tokens.
   The service account needs permission to send messages in this Firebase project
   (Firebase Cloud Messaging API Admin when setting up a dedicated account).

Use the matching project's service account on the backend. Changing Firebase
projects requires a new installed Android build and new token registration;
old-project device tokens cannot be delivered through the new project.

Google docs: https://firebase.google.com/docs/cloud-messaging/send/v1-api
Expo native tokens: https://docs.expo.dev/push-notifications/sending-notifications-custom/

## Release and operate

- Release the backend and frontend changes, and a new Android app build (or a
  compatible app update that includes the new token registration code). No live
  deployment or production database change is performed by adding this source.
- The idempotent migrations `db/migrations/20261208_site_attendance_reminders.sql`
  and `db/migrations/20261209_site_reminder_messages.sql` are applied by the reminder
  schema initializer under a database advisory lock before settings/scheduling.
  They add settings, audit, message-selection and delivery tables; attendance
  records are not modified.
- Backend must stay running. The startup-gated cron runs each minute on the
  primary process. A PostgreSQL advisory lock also prevents overlapping hosts
  from sending the same daily queue. Ensure the existing reminder cron flag is
  not false and the primary process is running.
- Sign into the installed Android app; allow notifications. Existing Android
  Expo tokens migrate to native FCM when this client registers. Profile >
  Notifications > Enable / retry can confirm registration. Native token refresh and
  returning to the foreground refresh backend registration.
- Superadmin > Self Attendance > **Attendance Reminders**
  (`/site-attendance-reminders`): search **Human Matrix Indore**, enable punch-out,
  choose **18:40 IST**, and save that row. Enable punch-in separately if desired.
  Every site starts OFF. Existing individual cutoff-based default reminders are
  replaced by these explicitly configured site schedules.
- **Send punch-out now** sends only to eligible users at the selected attendance
  site, even when its daily schedule is OFF. It never punches anyone out.
- Punch-out: today's open punches at that attendance site, excluding completed
  punches, inactive accounts and Self Attendance personal opt-outs. Regular
  employee self-punch tokens are supported; duplicate regular identities linked
  to Self Attendance are excluded. Transferred users' open punches use the site
  recorded on attendance, with current posting only as a fallback.
- Punch-in: active Self Attendance accounts assigned to the selected site with
  no attendance today and no older open punch. Approved leave, weekly off,
  holidays and personal opt-outs are excluded. Regular employee accounts are
  supported for punch-out reminders only.
- Each site gets 20 editable punch-in and 20 editable punch-out messages. Open
  **Edit punch-in/out messages**, edit titles/text, add/remove entries (1–20),
  and choose **Random** or **Fixed**. Random mode uses only checked entries;
  Fixed uses the selected radio entry. Click **Use these messages**, then save
  the site. Send now stays disabled while the site has unsaved edits.
- Random picks one message per site/type/IST day and persists the choice so all
  eligible recipients, later candidates and retries receive the same content.
  A new day draws again; random selections can repeat. Fixed sends the chosen
  message daily until changed. Different sites have independent settings.
  Changing message settings affects future queued messages, never re-sends to
  already accepted recipients; in-flight retries keep their recorded text.
  Send now shows the notification chosen by the server. Times remain independent
  of attendance cutoff/grace. Saving schedule-only requests from older clients
  preserves existing message settings.
- Daily uniqueness includes account, site, type and IST date. **Send now** shares
  the daily guard with the schedule. Repeated clicks do not duplicate pushes.
  Provider failures retry up to three attempts within 15 minutes and recheck
  attendance before retry. Turning a schedule OFF cancels its unsent automatic
  queue. No-device outcomes are shown separately. Send now can retry a terminal
  unsent failure/no-device/cancelled outcome after setup is fixed; already accepted
  pushes are never repeated. Rejected
  configuration credentials never deactivate otherwise valid devices.
- A server outage longer than the 15-minute recovery window skips stale
  reminders. A crash during an external send leaves a `sending` result for
  investigation; it is not blindly resent. Partial success across multiple
  devices is treated as sent to avoid duplicating successful device pushes.
- The screen reports provider acceptance, failed/unresolved attempts and missing
  device registrations. Acceptance is not proof that a phone displayed a banner.
  FCM message expiry is 15 minutes. Battery restrictions, connectivity and phone
  notification permission can affect display.

## Isolated verification

```powershell
# attendease-backend
node --test tests/firebasePush.test.js tests/selfAttendancePushService.test.js tests/siteReminderMessages.test.js tests/siteAttendanceReminders.integration.js tests/selfAttendanceReminderSettings.integration.js
# attendease-app
node --test tests/firebaseAppConfig.test.cjs tests/professionalPushRegistration.test.cjs
# MatrixTrack-Frontend-
npm test -- --watchAll=false --runInBand --runTestsByPath src/pages/SiteAttendanceReminders.test.js
```

These tests use mocked providers and isolated PostgreSQL. For real-device
acceptance, configure the service account, install the updated app, register a
test account on the chosen test site, create an open punch, then use **Send now**.
Verify foreground and background/lockscreen display, another site receiving
nothing, and no reminder after punch-out. Do not use production workers for a
test without choosing the target site and recipients deliberately.
