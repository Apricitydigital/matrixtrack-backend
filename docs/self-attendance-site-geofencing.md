# Site Geofencing Rollout

Super admin gets a dedicated **Site Geofencing Rollout** page at `/site-geofencing-rollout`, under Self Attendance. It lists City/Zone/Site, active account coverage with approved locations, pending requests, current ON/OFF status, and Enable/Disable controls. The normal geofence requests page links to it; the global toggle is no longer exposed there.

## Manual site-by-site workflow

1. Keep the site OFF while employees submit location requests. Requests and approvals work while enforcement is OFF.
2. Use **Review requests** to open the existing approval page filtered to that site's City/Zone/Ward.
3. Approve the locations, then choose **Enable geofencing** for that site when ready. The confirmation shows active accounts without an approved location and pending requests.
4. Start another site whenever desired. No clock, date or cron automatically activates the next site. Changing one site leaves all others unchanged. Disable reverses only that site's enforcement.

ON stores `required`; OFF stores `optional`. ON requires approved geofencing for employee punch-in and punch-out; OFF bypasses only boundary enforcement, preserving face checks, attendance blocking, duplicate protection and ordinary location capture. Backend uses the current mapped `self_attendance_employees.kothi_id`, never a client-selected exemption. Regular attendance is unchanged.

Existing settings are preserved until explicitly changed. Unconfigured sites retain their legacy global default for backward compatibility; the rollout UI offers only explicit per-site ON/OFF actions. The legacy settings API remains compatible, and an explicit site override takes precedence over that default.

Coverage counts active stored account IDs, not names or phone numbers. Pending requests are counted against their requested site, so transfers do not move old requests to another site's review link. Counts are fetched only for the current page's sites.

Only the existing configured MT super-admin identities may read or write rollout settings. Backend rechecks the current account from DB, assigned-city scope and loaded policy version. Configuration and old/new audit records commit atomically; audit failure rolls back a policy change.

API: GET `/admin/self-attendance-geofencing/site-policies`; PATCH `/:siteId` with `policy` (`required`/`optional`) and `expected_updated_at`. The API also retains `default` as a backward-compatible reset, although the rollout page does not offer it.

Database migration `20261202_site_geofence_policies.sql` creates policy/audit tables idempotently. Deploy backend and admin frontend together. Existing apps already use the effective status boolean and server validation; the app update also labels optional geofencing clearly. No production policies or punches were changed by the isolated tests.

Verification covers submitting and approving while OFF, enabling afterwards, another site's isolation, shared status/punch validation, permission and city boundaries, stale edits, audit rollback, site transfer counts, sidebar/route access and the review-page deep link.
