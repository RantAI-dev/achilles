# Org admin and access control

Organization owners and admins manage users, teams, departments, user groups, and orphaned or dissolved channels while enforcing RBAC hierarchy, tenant isolation, and guest boundaries.

- Where: Left rail > Admin (`/admin`) > Teams & Spaces, Users, Departments, User Groups, or Chats tab
- Shortcut: none
- Spec: docs/specs/org-admin.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with seeded org fixtures containing at least one `owner`, one `admin`, one `member`, one `guest`, and a second org for cross-tenant isolation checks.

## Must be true

- Non-admins navigating to `/admin` see "Admin Console Restricted" and receive `403 permission_denied`; guests get `403` before `404` on teams/departments/groups and see only themselves in directory (E9, E10, E18).
- Owner/admin hierarchy, self-target guard, and last-active-owner lock hold even under concurrent mutual deactivation races (E1, E7, E11, E12).
- Cross-org entity IDs return `404 not_found`, invalid `defaultSpaceId` returns uniform `400`, and multi-org users are protected from single-org reset/resend (`403`) (E13).
- Department depth (`<= 10`), org count (`<= 1,000`), cycle checks (departments & managers through deactivated users), and field bounds are enforced (E5, E6, E14, E15).
- Team deletion blocks on open Work requests (`409 team_has_open_requests`), otherwise detaches team Spaces to `private` with a direct manager and preserves live meetings; department deletion blocks on children or active/invited members (E2, E3, E8, E16).
- Admin chat restore, owner assignment, and unarchive recover dissolved/orphaned channels without leaking history to removed members (E4, E17).
- Rate limits on invite resend (`429`), append-only `audit_logs`, and keyset pagination hold at scale (E19, E20).

## Must be fast

- Admin list pages (`limit <= 200`) return within 1 s locally using keyset cursors; rendering user rows must not degrade quadratically at large org sizes (E20).

## States to capture

- Member/guest "Admin Console Restricted" screen, Users tab across `active`/`invited`/`deactivated` roles, `InviteUserDialog` (owner vs admin role picker), Teams & Spaces with `ManageTeamDialog` & delete block, Departments tree with 409 blocked delete, User Groups roster, and Chats tab (`Orphaned`/`Archived`/`Dissolved`) with `Restore` and `Assign owner`.

## Traps

- Org role promotion/demotion has no live API or UI yet; test role differences with distinct invited accounts.
- `Security & DLP`, `SSO`, `AI Governance`, and `Audit Logs` tabs are demo/hybrid-only and hidden in live `api` mode.
- Known UI/code gaps tracked from audit: `MemberProfileDialog` reads `useDirectory()` (active only, blank for invited users), `UserRow` hides `Deactivate` for `invited` rows and shows manager/action controls on invalid rows, `CreateTeamDialog` strips trailing `-` on keystroke, and `UserGroupMembersDialog` hides `invited` members.
