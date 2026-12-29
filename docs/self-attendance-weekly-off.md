# SelfAttendance designations and weekly offs

The SelfAttendance department has three additional responsibilities: **Project Head / Site Head**, **HO Coordinator**, and **Head of Department**. Multiple responsibilities can be assigned to one self_attendance independently of the existing primary `SelfAttendance` designation.

## Admin setup

In the admin web app, open **SelfAttendance Designations** in the sidebar (`/self-attendance-designations`). Search by self_attendance name, employee ID or city; filter by designation and city. Select a self_attendance, choose multiple designations, and select kothis across cities/zones. Site search, selected-only view and bulk selection apply to visible results. Filters do not clear selected sites in other cities. Settings also links to this page.

Delegate access using the `self-attendance-weekly-off` module (`view` or `write`), exposed in Settings and as `self_attendance_weekly_off` in Admin Management. The dedicated page requires this module's permission independently of Settings access. Backend assignment operations require admin authentication, module permission, and city scope. A partial-city admin cannot remove an existing site assignment outside that scope.

## Week offs for a site or an employee

Admins with `self-attendance-weekly-off` write access open **Employee Management > Week Offs** (`/week-offs`) and save weekly days for everyone at a site or for one employee, Regular or Self Attendance. Rows are only added to `week_off_rules` (`20261229_week_off_rules.sql`), so the table is also the history.

- The setting saved last wins from its start date. A site setting covers people added later and replaces individual settings saved before it, including Self Attendance schedules set in the app or by leave allocation. An individual setting saved afterwards is the exception.
- Saving no days on this page means no week off. An empty schedule from registration approval or leave allocation only means nothing was chosen, so the site setting applies. Approved one-day swaps still apply on top.
- Past start dates are allowed here, unlike in the app. For Self Attendance employees they change past weekly offs and therefore paid days.
- For Regular employees the setting only affects how attendance reports show days without attendance. Present and absent totals do not change.
- Merging duplicates keeps the main account's setting.

API: `GET /admin/week-offs`, `GET /admin/week-offs/:siteId/employees`, `POST /admin/week-offs` with `site_id`, `week_off_days` (0 = Sunday), `effective_from`, and for one employee `employee_kind` (`regular` or `self`) and `employee_id`. All are limited to the admin's cities and zones.

## SelfAttendance app

- Project Head / Site Head: **Workspace > Week Off**, employee search/site filter, one initial repeating setup per employee, template download and `.xlsx` upload. Existing schedules stay active until that initial setup. The setup allowance belongs to the employee and cannot be reset by switching Project Heads or sites.
- HO Coordinator: **Workspace > Week Off > Requests**, review one-time date adjustments and view employee schedules/history. Coordinators no longer edit the repeating schedule through this workflow.
- Head of Department: **Workspace > Week Off** and dashboard overview, daily counts, employee schedules, coordinator update counts and history.
- All roles, including Head of Department and dual-role self_attendances, can only view explicitly assigned sites and their active employees, dashboard, history and exports. No site assignments means no visible sites or employees. Head of Department is view-only. An independent assigned HO Coordinator approves/rejects adjustments; neither the requester nor the affected employee can approve their own adjustment.
- The feature manages active **self_attendance employees** in their assigned kothis. Ordinary employee attendance remains a separate existing workflow.

Template columns are `Employee Name`, `Employee ID`, `Assigned Site`, `Weekly-Off Day`. Employee ID is the employee code, falling back to the permanent self_attendance UUID. Names are display values; matching uses the ID. Weekday values accept full names or 0–6 (Sunday=0). The Project Head assigns one weekly day per employee. Their template includes employees awaiting initial setup; subsequent permanent edits are rejected, including via upload. Existing legacy schedules with multiple days remain readable until changed.

Uploads must be one `.xlsx` file, at most 5 MB and 10,000 rows. Each populated row must have a valid day. Unknown/ambiguous employees, duplicates, incorrect sites or unauthorized employees reject the entire upload. The response lists row errors and makes no changes.

## Dates, history and attendance

Changes apply from today in IST or a selected future date, repeating until another effective change. Retroactive dates are rejected. Future-dated changes become active on their effective date. Past dated history remains available, and legacy schedules receive a baseline so older reports retain their previous configuration.

Daily and monthly attendance, the attendance timeline/CSV download, range summaries and payable-day calculations use the schedule effective on each date. Worked weekly offs preserve punch records and show the weekly-off flag. Attendance, approved leave, scoped holidays and weekly offs overlapping on one date count as **one paid day**. Coordinator identity, old/new days, effective date and change time are recorded. Existing admin leave-allocation weekly-off edits also produce history.

## Deployment and verification

The additive `20261202_weekly_off_adjustments.sql` migration runs after the original history/recovery migrations at every startup. It adds initial setup records and Pending/Approved/Rejected dated adjustments, preserving prior schedules and recovery guards. It resolves approved swaps through the existing date-aware SQL helpers used by attendance, payroll, leave conflicts and reminders. An approved swap removes only the original off date and adds only its replacement; future regular occurrences continue unchanged. Pending/rejected requests do not change attendance. Both dates must still be current/future at approval. Overlapping adjustments, leave conflicts, a replacement with attendance, or an existing replacement holiday/off are rejected. Original-date work punches are preserved. Requests record requester/reviewer identity, timestamps, reasons and decisions, with notifications and post-commit push attempts.

Phone users can open **Workspace > Week Off > Employees** to set the initial off or request an adjustment, and **Requests** to see/review status and history. API additions: `GET/POST /professional/weekly-off/adjustments` and `POST /professional/weekly-off/adjustments/:id/review` (`decision: approve|reject`, rejection note required). Role/site access is rechecked inside write transactions. Deploy the backend/migration before releasing the updated mobile app; development verification does not deploy either component.

Backend startup runs `db/migrations/20261009_self_attendance_weekly_off.sql` in a transaction. It creates designation/site mappings, dated history, SQL helpers and RBAC permissions. It is safe to run again. Deploy the backend migration before the updated admin web/mobile clients. This change does not itself publish a new mobile build.

Run unit/regression tests:

```powershell
node --test tests/*.test.js
```

Run SQL, assignment, Excel, attendance and payroll verification against the configured database:

```powershell
node scripts/verify-self-attendance-weekly-off.js
```

The verifier creates an isolated schema inside a transaction and rolls everything back; it does not edit application records. Alternatively install `@electric-sql/pglite` as an optional local test dependency and run `node scripts/verify-self-attendance-weekly-off.js --local-pg`. `WEEKLY_OFF_PGLITE_PATH` may point to an external workspace installation of that package.
