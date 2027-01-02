# Spec: Org admin and access control

Feature map: `docs/features/org-admin.md`

## Problem and user

Organization owners and admins manage user onboarding, deactivation, reporting lines, departments, teams, user groups, and orphaned or dissolved channels, while the permission layer enforces strict tenant and guest isolation across every module. Problems at admin boundaries — faulty owner/admin hierarchy checks, last-owner lockout, guest privilege escape, department/manager cycles, or unsafe team deletion — cause security breaches or irreversible workspace breakage. This spec locks the positive, boundary, and negative rules for live org administration and RBAC so automated tests and verification flows catch regressions.

## Scope

- Admin user management (`/v1/admin/users*`): list, invite (`owner`/`admin`/`member`/`guest`), deactivate, reactivate, password reset, invite resend, manager assignment, and profile edits.
- Departments (`/v1/departments*`): hierarchical tree CRUD (up to depth 10 and 1,000 per org), head assignment, move cycle checks, and safe deletion.
- Teams (`/v1/teams*`): CRUD with optional `autoSpace` and `Idempotency-Key`, lead transfer, team-lead roster management, Space detaching, and Work/Calendar deletion guards.
- User groups (`/v1/user-groups*`): CRUD, membership management, and `group:{id}#member` tuple synchronization.
- Admin chat oversight (`/v1/admin/conversations*`): orphaned/archived/dissolved metadata listing, channel restore, and owner assignment.
- Tenant isolation and ReBAC guest boundaries.

## Not in scope

- Org role promotion/demotion after invite (not yet implemented in API or UI).
- Audit Logs UI/API, DLP, SSO/Directory Sync, and AI Governance (demo/hybrid-only tabs today; no live server endpoints).
- Calendar org settings/rooms and Workspace org settings (covered by `calendar` and `drive` specs).

## Decisions

- Org role hierarchy is enforced: `owner` manages all roles; `admin` invites and manages `member`/`guest` (and invites `admin`, never `owner`), and cannot deactivate, reactivate, reset password, or resend invite for an `owner` or another `admin`.
- An organization must always retain at least one `active` owner (owner rows are checked in a fixed order, and `invited` owners do not count toward the one); callers cannot deactivate, reactivate, or reset themselves (`409 conflict`).
- Guests are denied access to `/v1/admin/*`, `/v1/teams*`, `/v1/departments*`, and `/v1/user-groups*` (`403 permission_denied` before `404`), see only themselves with stripped org fields in `/v1/contacts/directory`, and are blocked at both `achilles-perm` policy and DB CHECK from holding tuples on `org`, `team`, or `group`.
- A foreign-org ID in the path returns `404 not_found`; a foreign-org ID in the request body returns `400 invalid_request` on its field (`PATCH /v1/teams/{id}` `defaultSpaceId` is the same `400` for every invalid value), except `assign-owner`, whose body user ID returns `404 not_found`; for a user with memberships in two organizations, a password reset returns `403 permission_denied` only for an active membership and an invite resend only for a pending one (a non-active reset target returns `404 not_found`, a non-pending resend target returns `409 invite_not_pending`).
- Deleting a team refuses with `409 team_has_open_requests` when open Work requests reference it, or any current-revision step of a pending or changes-requested request names it, even an already approved step; otherwise it detaches team Spaces to `private` with a direct manager (never deleting files), removes team calendar events, ends idle team meetings (`event_cancelled`), and lets live meetings finish.

## Design

- Kind: `existing pattern`: the live `/admin` console (`Teams & Spaces`, `Users`, `Departments`, `User Groups`, `Chats` tabs and dialogs) in `apps/web/src/modules/admin/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Org owner invites a member, the member accepts the invite, the owner assigns their department/profile and manager, adds them to a team and user group, then deactivates them from Admin > Users → the user appears across admin tabs, loses HTTP/WS access immediately on deactivation, and can be reactivated later | verify |
| E2 | positive | Org owner or admin creates a team with `autoSpace: true` and an `Idempotency-Key`, transfers lead to another member, and lets that team lead add and remove roster members → team Space is provisioned, new lead can manage roster (`201`/`204`), and the old lead loses roster rights (`403`) when the old lead is a non-admin member; an old lead who is an org admin can still manage the roster | test |
| E3 | positive | Org owner or admin deletes a team that has a team Space and an idle + live team meeting but no open Work requests → returns `204`, detaches the Space to `private` with the lead (or deleting admin) as direct manager so files stay intact, ends idle meetings (`event_cancelled`), and lets live meetings continue | test |
| E4 | positive | Org owner or admin restores a dissolved channel (`POST /v1/admin/conversations/{id}/restore`) → the channel is archived with no members and its history intact; the admin then assigns an active internal owner (`assign-owner`) and unarchives it → the channel is open with one owner, the new owner gets `lastReadSeq = lastSeq`, and removed former members still get `404` | test |
| E5 | boundary | Department hierarchy hits depth 10 and 1,000 departments per org → level 10 and the 1,000th department succeed (`201`); level 11 (or moving a 2-level subtree under level 9) returns `400 invalid_request` on `/parentId`, the 1,001st returns `409 conflict`, and a sibling department with an existing sibling name returns `409 conflict` | test |
| E6 | boundary | Admin submits exact field boundaries (handle 50 chars `^[a-z0-9][a-z0-9_-]{0,49}$`, name 120, description 500, jobTitle 120, displayName 200, email 254 bytes, `workingHours` `00:00`..`24:00`, `limit=200` / `limit=100000`) → exact bounds succeed and `limit>200` clamps to 200; +1 char, `start >= end`, lowercase timezone `"asia/jakarta"`, or `limit<=0` return `400 invalid_request` | test |
| E7 | boundary | Two active owners who are the only active owners concurrently deactivate each other, or two admins concurrently set `A.manager = B` and `B.manager = A`, or concurrently transfer a team's lead → one deactivation returns `200` and the other returns `401`, the org keeps 1 active owner, the manager cycle fails (`400`), and the team ends with one consistent lead | test |
| E8 | boundary | Team creation repeats the same `Idempotency-Key` with reordered/duplicated `memberIds` vs a different body, and team deletion races an in-flight Work request → identical canonical key replays `201` with the original team, mismatched payload returns `409 conflict`, and, with no other blocker, a new open Work request for the team racing the delete either commits first (deletion returns `409 team_has_open_requests`) or the deletion commits first (request creation returns `404 not_found`) | test |
| E9 | negative | Unauthenticated caller hits any `/v1/admin/*`, `/v1/teams*`, `/v1/departments*`, or `/v1/user-groups*` route → returns `401 unauthenticated` | test |
| E10 | negative | Member or guest opens `/admin` in the browser → they land on their first allowed module, and Admin is not in their rail; a member or guest sends a well-formed request to `/v1/admin/*` → `403 permission_denied`; a guest calling `/v1/teams*`, `/v1/departments*`, or `/v1/user-groups*` (even with missing IDs) gets `403` before `404`, and `GET /v1/contacts/directory` returns only self with stripped org fields | verify |
| E11 | negative | Org admin invites `role: "owner"` or calls `deactivate`/`reactivate`/`password-reset`/`resend-invite` targeting an `owner` or another `admin`, OR non-admin team lead calls `PATCH`/`DELETE /v1/teams/{id}` or writes another team's roster → returns `403 permission_denied` | test |
| E12 | negative | Owner or admin calls `deactivate`, `reactivate`, or `password-reset` on themselves → `409 conflict` and nothing changes; the org keeps at least one active owner (an `invited` owner does not count toward the one) | test |
| E13 | negative | Org A owner calls any user/team/department/group/admin-chat route with an Org B ID in the path, or, for a user with memberships in two organizations, requests a password reset for an active membership or an invite resend for a pending one → the path-ID routes return `404 not_found` and the reset/resend returns `403 permission_denied` | verify |
| E22 | negative | An owner requests a password reset for another multi-org user whose membership in the caller's org is not active, or an admin does so for such a member or guest → `404 not_found` | test |
| E23 | negative | An owner resends an invite for a multi-org user whose membership in the caller's org is not pending, or an admin does so for such a member or guest → `409 invite_not_pending` | test |
| E21 | negative | Caller sends a foreign-org ID in a request body (for example `managerId`, `parentId`, or `leadId`), or a foreign/private/other-team Space ID in `PATCH /v1/teams/{id}` `defaultSpaceId` → `400 invalid_request` on that field (every invalid `defaultSpaceId` value gives the same `400`); the exception is `assign-owner`, whose body user ID outside the org returns `404 not_found` | test |
| E14 | negative | Caller submits missing/null required fields (`PATCH /admin/users/{id}` `{}`, `jobTitle: null`, `leadId: null`, `autoSpace: true` + `defaultSpaceId: null`, `restore` `{ force: true }`), unknown JSON fields, non-UUID path params, malformed/cross-state cursors, or a body over 16 KiB (over 64 KiB on admin chat restore and assign-owner) → returns `400 invalid_request` or `413 payload_too_large` | test |
| E15 | negative | Admin sets a department's `parentId` to itself or a descendant, or sets a user's `managerId` creating a cycle (including through a deactivated member) or depth >= 1000 → returns `400 invalid_request` on `/parentId` or `/managerId` | test |
| E16 | negative | Admin deletes a team named by an open Work request or by any current-revision step of a pending or changes-requested request, even an already approved step, deletes a department with a child department or active/invited member, or removes a team's current `lead_id` without transferring lead → returns `409 team_has_open_requests` (team) or `409 conflict` (department / team lead) and preserves all records | test |
| E17 | negative | Admin assigns the current owner again on an undissolved channel → `204` without changes; admin calls `assign-owner` on a dissolved channel → `409 conflict` | test |
| E24 | negative | Admin assigns someone else as owner while the channel already has an eligible owner → `409 conflict` | test |
| E25 | negative | Admin assigns a user with no membership in the caller's org as channel owner → `404 not_found` | test |
| E26 | negative | Admin assigns a guest, deactivated, or invited member of the org, or someone on the channel roster through another org, as owner of a channel without an eligible owner → `409 conflict` | test |
| E18 | negative | Direct write attempts to grant a guest a tuple on `org`, `team`, or `group` → the grant is refused | test |
| E19 | negative | Admin hits `POST /v1/admin/users/{id}/resend-invite` 4 times in 15 minutes → 4th returns `429 rate_limited` with `Retry-After`, writes no audit entry, and keeps the 3rd link valid | test |
| E27 | negative | Direct SQL attempts to `UPDATE`, `DELETE`, or `TRUNCATE` the audit log → refused by the append-only trigger | test |
| E20 | boundary | Caller paginates `/v1/admin/users`, `/v1/teams`, `/v1/user-groups`, `/v1/departments`, or `/v1/admin/conversations` → the server returns one page at a time (`limit` at most 200, larger values clamp to 200) with a cursor to the next page | test |
| E28 | negative | A lead adds an eligible person who is already on the team → `409 conflict`, and the person appears once on the roster | test |
| E29 | negative | An org admin repeats restore on an already restored channel → `204` without any roster or history change | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E9, E10, E11, E12, E13, E18, E22, E23, E24, E25, E26 |
| Bad input: empty, too long, missing, null | E5, E6, E14, E15 |
| Same moment: twice, or two people at once | E7, E8, E29 |
| Data loss: erased, half done, not undoable | E3, E4, E16, E19, E27 |
| Load: a tenant with 100,000 of these | E6, E19, E20 |

## Limits

- Request JSON body limit: 16 KiB (`413 payload_too_large`); 64 KiB on admin chat restore and assign-owner.
- List pagination across all org/admin endpoints: default `limit = 50`, max `200` (clamped; `<= 0` returns `400`).
- Departments: max depth `10` (root = 1), max `1,000` per org, sibling name unique (`1..=120` chars).
- Manager chain cycle check depth cap: `1,000`.
- Team & user group handles: `1..=50` chars matching `^[a-z0-9][a-z0-9_-]{0,49}$`, unique per org within each type; `Idempotency-Key` TTL `24 h` (`86,400 s`) on team creation.
- Invite TTL `7 days`, password reset TTL `1 hour`, invite resend rate limit `3` per target user per 15-minute window.
- ReBAC permission traversal depth: `MAX_DEPTH = 16`.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | negative | An admin's membership is deactivated after authentication but before a team update, deletion, or roster change commits → the change is refused with `401 unauthenticated`; the same result applies to a channel restore or owner assignment in flight | test |
| P2 | positive | Opening Admin > Users → the user list loads one page at a time from the server, and the first rows are ready after the first page request | verify |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
