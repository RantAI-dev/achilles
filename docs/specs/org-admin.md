# Spec: Org admin and access control

Feature map: `docs/features/org-admin.md`

## Problem and user

Organization owners and admins manage user onboarding, deactivation, reporting lines, departments, teams, user groups, and orphaned or dissolved channels, while the permission layer enforces strict tenant and guest isolation across every module. Bugs at admin boundaries — broken owner/admin hierarchy checks, last-owner lockout, guest privilege escape, missing in-transaction deactivation rechecks, department/manager cycles, or unsafe team deletion — cause security breaches or irreversible workspace breakage. This spec locks the positive, boundary, and negative rules for live org administration and RBAC so automated tests and verification flows catch regressions.

## Scope

- Admin user management (`/v1/admin/users*`): list, invite (`owner`/`admin`/`member`/`guest`), deactivate, reactivate, password reset, invite resend, manager assignment, and profile edits.
- Departments (`/v1/departments*`): hierarchical tree CRUD (up to depth 10 and 1,000 per org), head assignment, move cycle checks, and safe deletion.
- Teams (`/v1/teams*`): CRUD with optional `autoSpace` and `Idempotency-Key`, lead transfer, team-lead roster management, Space detaching, and Work/Calendar deletion guards.
- User groups (`/v1/user-groups*`): CRUD, membership management, and `group:{id}#member` tuple synchronization.
- Admin chat oversight (`/v1/admin/conversations*`): orphaned/archived/dissolved metadata listing, channel restore, and owner assignment.
- Tenant isolation and ReBAC guest boundaries (`achilles-perm`, `achilles-audit`).

## Not in scope

- Org role promotion/demotion after invite (not yet implemented in API or UI; tracked separately).
- Audit Logs UI/API, DLP, SSO/Directory Sync, and AI Governance (demo/hybrid-only tabs today; no live server endpoints).
- Calendar org settings/rooms and Workspace org settings (covered by `calendar` and `drive` specs).

## Decisions

- Org role hierarchy is enforced strictly: `owner` manages all roles; `admin` invites and manages `member`/`guest` (and invites `admin`, never `owner`), and cannot deactivate, reactivate, reset password, or resend invite for an `owner` or another `admin`.
- An organization must always retain at least one `active` owner (`lock_active_owners` in `om.id` order prevents mutual deactivation races and ignores `invited` owners); callers cannot deactivate, reactivate, or reset themselves (`409 conflict`).
- Guests are denied access to `/v1/admin/*`, `/v1/teams*`, `/v1/departments*`, and `/v1/user-groups*` (`403 permission_denied` before `404`), see only themselves with stripped org fields in `/v1/contacts/directory`, and are blocked at both `achilles-perm` policy and DB CHECK from holding tuples on `org`, `team`, or `group`.
- Foreign-org IDs always return `404 not_found` (or identical `400 invalid_request` on `PATCH /v1/teams/{id}` `defaultSpaceId`) so no admin endpoint acts as a cross-tenant existence oracle; multi-org users cannot have their password reset or invite resent by a single org (`403 permission_denied`).
- Deleting a team refuses with `409 team_has_open_requests` when open Work requests or active approval steps reference it; otherwise it detaches team Spaces to `private` with a direct manager (never deleting files), removes team calendar events, ends idle team meetings (`event_cancelled`), and lets live meetings finish.

## Design

- Kind: `existing pattern`: the live `/admin` console (`Teams & Spaces`, `Users`, `Departments`, `User Groups`, `Chats` tabs and dialogs) in `apps/web/src/modules/admin/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Org owner invites a member, assigns their department/profile and manager, adds them to a team and user group, then deactivates them from Admin > Users → user appears across admin tabs, loses HTTP/WS access immediately on deactivation, and can be reactivated later | verify |
| E2 | positive | Org owner or admin creates a team with `autoSpace: true` and an `Idempotency-Key`, transfers lead to another member, and lets that team lead add and remove roster members → team Space is provisioned, new lead can manage roster (`201`/`204`), and old lead loses roster rights (`403`) | test |
| E3 | positive | Org owner or admin deletes a team that has a team Space and an idle + live team meeting but no open Work requests → returns `204`, detaches the Space to `private` with the lead (or deleting admin) as direct manager so files stay intact, ends idle meetings (`event_cancelled`), and lets live meetings continue | test |
| E4 | positive | Org owner or admin restores a dissolved channel (`POST /v1/admin/conversations/{id}/restore`), assigns an active internal owner (`assign-owner`), and unarchives it → channel returns archived/orphaned with history intact, new owner gets `lastReadSeq = lastSeq`, and removed former members still get `404` | test |
| E5 | boundary | Department hierarchy hits depth 10 and 1,000 departments per org → level 10 and the 1,000th department succeed (`201`); level 11 (or moving a 2-level subtree under level 9) returns `400 invalid_request` on `/parentId`, and the 1,001st returns `409 conflict` | test |
| E6 | boundary | Admin submits exact field boundaries (handle 50 chars `^[a-z0-9][a-z0-9_-]{0,49}$`, name 120, description 500, jobTitle 120, displayName 200, email 254 bytes, `workingHours` `00:00`..`24:00`, `limit=200` / `limit=100000`) → exact bounds succeed and `limit>200` clamps to 200; +1 char, `start >= end`, lowercase timezone `"asia/jakarta"`, or `limit<=0` return `400 invalid_request` | test |
| E7 | boundary | Two active owners concurrently call `POST /v1/admin/users/{other}/deactivate`, or two admins concurrently set `A.manager = B` and `B.manager = A`, or concurrently transfer a team's lead → locks serialize without deadlock; org keeps 1 active owner (`200` + `401`/`409`), manager cycle fails (`400`), and team ends with one consistent lead | test |
| E8 | boundary | Team creation repeats the same `Idempotency-Key` with reordered/duplicated `memberIds` vs a different body, and team deletion races an in-flight Work request → identical canonical key replays `201` with the original team, mismatched payload returns `409 conflict`, and racing open request either commits and blocks delete (`409 team_has_open_requests`) or fails FK after delete | test |
| E9 | negative | Unauthenticated caller hits any `/v1/admin/*`, `/v1/teams*`, `/v1/departments*`, or `/v1/user-groups*` route → returns `401 unauthenticated` | test |
| E10 | negative | Member or guest hits `/admin` in browser or calls `/v1/admin/*` → UI shows "Admin Console Restricted" and API returns `403 permission_denied`; guest calling `/v1/teams*`, `/v1/departments*`, `/v1/user-groups*` (even missing IDs) gets `403` before `404`, and `GET /v1/contacts/directory` returns only self with stripped org fields | verify |
| E11 | negative | Org admin invites `role: "owner"` or calls `deactivate`/`reactivate`/`password-reset`/`resend-invite` targeting an `owner` or another `admin`, OR non-admin team lead calls `PATCH`/`DELETE /v1/teams/{id}` or writes another team's roster → returns `403 permission_denied` | test |
| E12 | negative | Owner or admin calls `deactivate`, `reactivate`, or `password-reset` on themselves, or tries to deactivate the last active owner (even if an `invited` owner exists) → returns `409 conflict` and changes nothing | test |
| E13 | negative | Org A owner calls any user/team/department/group/admin-chat route using Org B's ID, or targets a multi-org user for `password-reset`/`resend-invite`, or sends foreign/private/other-team Space ID in `PATCH /v1/teams/{id}` `defaultSpaceId` → cross-org entity routes return `404 not_found`, multi-org reset/resend returns `403 permission_denied`, and all invalid `defaultSpaceId` values return identical `400 invalid_request` | verify |
| E14 | negative | Caller submits missing/null required fields (`PATCH /admin/users/{id}` `{}`, `jobTitle: null`, `leadId: null`, `autoSpace: true` + `defaultSpaceId: null`, `restore` `{ force: true }`), unknown JSON fields, non-UUID path params, malformed/cross-state cursors, or >16 KiB body → returns `400 invalid_request` or `413 payload_too_large` | test |
| E15 | negative | Admin sets a department's `parentId` to itself or a descendant, or sets a user's `managerId` creating a cycle (including through a deactivated member) or depth >= 1000 → returns `400 invalid_request` on `/parentId` or `/managerId` | test |
| E16 | negative | Admin deletes a team referenced by open Work requests or active approval steps, deletes a department with a child department or active/invited member, or removes a team's current `lead_id` without transferring lead → returns `409 team_has_open_requests` (team) or `409 conflict` (department / team lead) and preserves all records | test |
| E17 | negative | Admin tries to assign a guest, deactivated, invited, or external-org user as owner of an orphaned channel, or calls `assign-owner` on a dissolved channel or one that already has an eligible owner → returns `409 conflict` (or `404 not_found` for non-org user/channel) | test |
| E18 | negative | Direct ReBAC write attempts to grant `guest:<id>` a tuple on `org`, `team`, or `group`, or a concurrently deactivated admin submits team/department/group/user/admin-chat mutations → guest tuple write is blocked by both `achilles-perm` policy and DB CHECK constraint (`GuestNotAllowed`), and deactivated callers are rejected (`401 unauthenticated`) on in-transaction recheck | test |
| E19 | negative | Admin hits `POST /v1/admin/users/{id}/resend-invite` 4 times in 15 minutes → 4th returns `429 rate_limited` with `Retry-After`, writes no audit entry, and keeps the 3rd link valid; `audit_logs` refuses any SQL `UPDATE`/`DELETE`/`TRUNCATE` via append-only trigger | test |
| E20 | boundary | Org with 100,000 users, teams, groups, or channels paginates `/v1/admin/users`, `/v1/teams`, `/v1/user-groups`, `/v1/departments`, and `/v1/admin/conversations` → server uses keyset pagination (`limit <= 200`, never `OFFSET`), without O(N²) client freezes or per-member N+1 transaction timeouts on large team/group deletes | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E13, E18 |
| Bad input: empty, too long, missing, null | E5, E6, E14, E15 |
| Same moment: twice, or two people at once | E7, E8, E18 |
| Data loss: erased, half done, not undoable | E3, E4, E16, E19 |
| Load: a tenant with 100,000 of these | E6, E19, E20 |

## Limits

- Request JSON body limit: 16 KiB (`413 payload_too_large`).
- List pagination across all org/admin endpoints: default `limit = 50`, max `200` (clamped; `<= 0` returns `400`).
- Departments: max depth `10` (root = 1), max `1,000` per org, sibling name unique (`1..=120` chars).
- Manager chain cycle check depth cap: `1,000`.
- Team & user group handles: `1..=50` chars matching `^[a-z0-9][a-z0-9_-]{0,49}$`, unique per org within each type; `Idempotency-Key` TTL `24 h` (`86,400 s`) on team creation.
- Invite TTL `7 days`, password reset TTL `1 hour`, invite resend rate limit `3` per target user per 15-minute window.
- ReBAC permission traversal depth: `MAX_DEPTH = 16`.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
