# Org admin and access control

Organization owners and admins manage users, teams, departments, user groups, and orphaned or dissolved channels while enforcing RBAC hierarchy, tenant isolation, and guest boundaries.

- Where: Left rail > Admin (`/admin`) > Teams & Spaces, Users, Departments, User Groups, or Chats tab (a member or guest opening `/admin` lands on their first allowed module; Admin is not in their rail)
- Shortcut: none
- Spec: docs/specs/org-admin.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with seeded org fixtures containing at least one `owner`, one `admin`, one `member`, one `guest`, and a second org for cross-tenant isolation checks.

## Must be true

- A member or guest opening `/admin` lands on their first allowed module, with no Admin entry in the rail; a well-formed request to `/v1/admin/*` from a non-admin returns `403 permission_denied`; guests get `403` before `404` on teams/departments/groups and see only themselves in directory (E9, E10, E18).
- Owner/admin hierarchy, self-target guard, and last-active-owner lock hold even under concurrent mutual deactivation races (E1, E7, E11, E12).
- A cross-org ID in the path returns `404 not_found`; a cross-org ID in the body returns `400` on its field (except `assign-owner`, which returns `404`); for a multi-org user the caller may manage, reset returns `403` only for an active membership (`404` otherwise) and resend only for a pending one (`409` otherwise) (E13, E21, E22, E23).
- Department depth (`<= 10`), org count (`<= 1,000`), cycle checks (departments & managers through deactivated users), and field bounds are enforced (E5, E6, E14, E15).
- Team deletion blocks on open Work requests and on any current-revision step of a pending or changes-requested request (`409 team_has_open_requests`); a request committing first blocks the deletion, a deletion committing first makes request creation return `404`; otherwise deletion detaches team Spaces to `private` with a direct manager and preserves live meetings; department deletion blocks on children or active/invited members (E2, E3, E8, E16).
- Admin chat restore returns a dissolved channel archived with no members and its history intact; owner assignment and unarchive then open it with one owner, without leaking history to removed members (E4, E17).
- Rate limits on invite resend (`429`) hold, and admin lists page on the server (E19, E20).
- Assigning an owner is refused when one already exists or the person is not eligible; repeating a restore changes nothing (E24, E25, E26, E29).
- The audit log cannot be changed or emptied, and adding someone already on a team is refused without a duplicate (E27, E28).

## Must be fast

- No limit set for admin list response times; admin list pages return at most 200 rows per page with a cursor to the next page (E20).

## States to capture

- Member/guest opening `/admin` landing on their first allowed module, Users tab across `active`/`invited`/`deactivated` roles, `InviteUserDialog` (owner vs admin role picker), Teams & Spaces with `ManageTeamDialog` & delete block, Departments tree with 409 blocked delete, User Groups roster, and Chats tab (`Orphaned`/`Archived`/`Dissolved`) with `Restore` and `Assign owner`.

## Traps

- Org role promotion/demotion has no live API or UI yet; test role differences with distinct invited accounts.
- `Security & DLP`, `SSO`, `AI Governance`, and `Audit Logs` tabs are demo/hybrid-only and hidden in live `api` mode.
