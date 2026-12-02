# SelfAttendance leave approvals and employee calendar

New requests follow Employee → Project Head / Site Head (or Project Manager) → HO Coordinator. The existing `status` remains `pending` through both stages and becomes `approved` only after HO approval. `approval_stage` tracks `pending_pm`, `pending_ho`, `accepted` or `rejected`. Either reviewer can reject at their stage; rejection requires a note. The applicant cannot review their own request and the two reviewers must be different employees.

Pending requests whose leave date is before the current IST date automatically become Rejected. This includes PM-pending and HO-pending requests. A primary-instance cron catches them every minute; leave/report schema entry points also catch up before reading, including after downtime. Current-day and future requests remain pending; approved/rejected decisions are preserved. Each expiry records a system audit with before/after snapshots, `auto_rejected_at`, an explanatory note and one applicant notification, and releases reserved quota. The additive `20261016_self_attendance_leave_expiry.sql` migration installs the idempotent expiry function. Review also independently rejects stale requests.

Workspace → Team Leave Requests uses current designation assignments and explicit site access on every request. Head of Departments can view their assigned sites but cannot decide requests. The employee's Request Leave screen shows both reviewers, timestamps, notes and an expandable change history. Admin/supervisor direct decision endpoints return 403, preventing bypass of the required stages; allocation editing remains available under its existing permissions.

Leave requires an allocation for the selected leave type. All applicable monthly, quarterly, half-yearly and yearly limits apply to the requested date's period. Approved and pending requests consume available balance; rejection releases the reservation. Employee-row transaction locks serialize submissions, reviews and admin allocation edits. Quota is rechecked at each approval. Existing approved leave is preserved. Pending requests cannot be overwritten; rejected requests can be resubmitted and restart at PM. Existing punches or assigned Week Off prevent a new request or subsequent approval.

`self_attendance_leave_request_logs` stores actor identity, time, note and complete before/after JSON snapshots in the same transaction as the request update. Allocation changes continue to use the existing allocation audit log. Week Off assignments use the existing effective-dated version history. Request/decision notifications target the applicant and the assigned reviewers at the pending stage.

Attendance displays Approved Leave after final approval and Unapproved Leave (Pending/Rejected) otherwise. Pending/rejected leave does not become paid approved leave. Employee calendar cells explicitly label assigned Week Off days, including upcoming days; today's no-punch refresh preserves Week Off/leave/holiday instead of overwriting it with Absent. Home retains the existing Week Off today indicator. Attendance reports resolve PM/HO reviewer names as well as legacy admin names.

The additive migration `20261015_self_attendance_leave_workflow.sql` is applied transactionally by `ensureSelfAttendanceLeaveSchema` on first use. No live database was changed during development. Existing approved/rejected requests are mapped to final stages; existing pending requests start with PM.

API: existing self_attendance leave request/list/balance endpoints use the new workflow. Balance optionally takes `date=YYYY-MM-DD`. Team reviewers use `GET /api/self-attendance/leave/team-requests?status=pending&month=YYYY-MM` (month optional; latest 500) and `POST /api/self-attendance/leave/team-requests/:id/review` with `{decision:"allow"|"reject",note:"..."}`.

The mobile inbox now requests `grouped=true`: it selects the latest 100 authorized batch groups matching the month/status filter and returns every authorized date in those groups, including dates with other statuses. This avoids splitting a batch at the legacy 500-date limit. Legacy unbatched requests remain single-date groups, and older API consumers retain their existing response behavior. Open one combined card to approve/reject individual dates on the same page; untouched dates remain pending, with Approved/Pending/Rejected counts and the existing per-date hierarchy/history. Bulk submission creates one combined notification per reviewer, rather than one per date. Later first-stage decisions update the same batch notification for the final reviewer. Push delivery remains device/provider dependent. Deploy the backend before the updated app.

Local verification: `node tests/selfAttendanceLeaveWorkflow.integration.js` uses isolated PGlite and no live connections. Run the punch-cutoff and team-attendance integration suites plus weekly-off verification with `--local-pg` for regression coverage.
# Delegated leave allocation

The Leave Management page links to **Leave Allocation**, also available under the Self Attendance sidebar. Its employee directory works independently of submitted leave requests. Users can search by name, code or mobile, and filter by city, zone and ward/site.

In **Admin Management → Edit/Create Admin → Module Access → Self Attendance Leave Allocation**, choose **No Access**, **View Only** or **View & Edit**. The grant is stored as `self_attendance_leave_allocation` on canonical APIs (`professional_leave_allocation` for installed web clients). Existing custom admins receive no allocation grant automatically. The existing RBAC permission catalog supports the same view/write module for delegated supervisors. Owners and legacy unrestricted admins retain their access.

The backend checks the module permission and the employee's assigned-city scope for directory, quota, history and save endpoints. Quota writes do not grant Week Off write access. A separate allocation page can be opened with allocation permission even when the user has no leave-management permission.

The editor supports Casual, Medical and Paid quotas by month, quarter, half-year and year. Saving uses the existing allocation tables, so approved and pending requests continue to consume the same balance. A removed quota is actually removed; a leave type without configured allocation remains unavailable for requests. Zero is a valid quota. The page does not change leave-request approval routing.

Changes are transactional and audited with before/after values and actor. Invalid/duplicate rows fail the entire save. An expected-values check blocks stale editors. Saving identical values preserves allocation metadata. Week Off and existing attendance/leave requests are preserved by quota-only saves.

The additive `20261202_leave_allocation_permissions.sql` catalog migration is included in the existing startup migration runner. It registers view/write permissions without granting them to any account.


## Employee hierarchy and multiple-date Leave (December 2, 2026)

- `UNPAID` is displayed as **Leave**. It needs approval but has no allocation/quota. Approved Leave is visible separately from absence and earns no payable-day credit; Casual, Medical and Paid keep their existing quotas. Quarterly is a calendar quarter (3 months).
- `POST /self-attendance/leave/request` accepts legacy `date` or `dates` (1-366 unique dates). All dates share a batch ID and approval snapshot. Each date checks its own period/quota, Week Off, duplicate requests and attendance; one conflict rolls back the entire batch, logs and notifications. Resubmitting a rejected date takes the latest mapping.
- Admin **Leave Approval Hierarchy** (`/supervisor/professional-leave-hierarchy`) requires `self-attendance-leave-hierarchy` view/write. Custom admin/HR accounts are denied unless granted the module; directory and writes obey assigned city access. The editor searches active Self Attendance and regular employees with eligible app logins. First and final reviewers must differ and cannot be the requester. Existing site Project Head -> HO and HO -> HOD defaults remain until overridden.
- Mappings are version checked, audited and apply to new requests. Pending reassignment requires a reason, preserves completed decisions and immediately revokes the replaced pending reviewer. Reset restores the site default for new requests. Existing requests keep their snapshots.
- Delegated Self Attendance reviewers see Team Leave Requests in Workspace. Regular employee reviewers see the same inbox from Self Attendance; their authenticated employee ID is resolved server-side. Review permission is checked against the current pending snapshot and active account on every action. Designation/site checks still apply to default routes.
- Review identity, notes and timestamps live in `approval_chain` and request logs; regular reviewers also record their user ID. Both account types receive push attempts after commit. Actual phone push delivery remains device/provider dependent.
- Release the backend/migration and admin UI together, then release the app for multiple-date submission and delegated/regular approver inboxes. No production data was changed by the offline tests.


### Hierarchy directory: attendance identity and geography

The hierarchy directory returns exact stored-account `last_punch_in`, its `last_punch_out` and `last_punch_out_auto`. It does not combine punches by name, employee code or mobile, so duplicate accounts stay distinguishable. Failed attempts do not count as punch-ins. Full Account IDs are visible in the admin table. Block badges follow the existing attendance block/alias rules; inactive accounts display Blocked / Account inactive.

`GET /admin/self-attendance-leave-hierarchy` accepts optional positive-integer `city_id`, `zone_id`, `site_id` filters, combined with employee search and pagination. It returns scoped City/Zone/Ward-Site choices independently of the current search so filters remain usable on empty results. Dependent frontend selections reset on parent changes. Recent punch queries run only for the paginated accounts; directory reads do not modify attendance. No schema migration or app update is required for this directory change; backend and admin frontend both need deployment.
