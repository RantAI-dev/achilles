# Work management, requests, delivery, and catalog

Users intake requests and approvals, triage and deliver work items across projects, products, sprints, and releases, track controls/budgets/handovers, and organize personal tasks in My work.

- Where: Left rail > Work (`/tasks`: My work, All Work, Portfolio, Project, Product, Teams, Item drawer) and Requests (`ServerRequests`: Inbox, Team inbox, Approvals, Submitted, Catalog)
- Shortcut: Work outline `ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`; comment submit `Ctrl+Enter`/`Cmd+Enter`; Requests tabs `ArrowLeft`/`ArrowRight`/`Home`/`End`
- Spec: docs/specs/work.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `tasks` and `approvals` capabilities enabled and seeded projects, teams, and users (owner/admin, project lead, member, guest, plus a second org for isolation).

## Must be true

- A lead accepting a work request with an assignee creates fulfillment `in_progress` with a linked item in that assignee's My work, resolving it separately marks it resolved, and restricted approval details and budgets do not leak (E1, E11, E12, E44, E45, E46).
- Private projects, their items, and private products return `404` to non-members who are neither lead nor owner; org admins can read projectless items and ordinary projectless requests; a goal is readable by its owner, when unlinked, or when a linked project or product is readable, otherwise `404`; guests have scoped access (title edit with project access allowed, restricted writes `403`, own readable requests only, restriction screen in Requests) (E8, E9, E10, E21, E39, E40, E41, E42, E43, E48, E49, E50).
- Hierarchy depth (`<= 3`), one active sprint per project, unified parent+blocker cycle checks, transition rules (`story` cannot skip to `done`), optimistic locking (`expectedVersion`), idempotent creates, and atomic bulk-edit hold (E5, E6, E7, E13, E14, E29, E30, E31, E33, E36, E37, E38, E54).
- The handover recipient accepts, a manager archives and restores (`closed`), the project lead or an org admin reopens (`active`), and Release review → `scope_hash` token → confirm protects delivery integrity: listed changes invalidate the token, comments/watchers/rank do not, and grandchild approvals block on fully active paths (E2, E3, E17, E19, E25, E26).
- Team deletion blocks while a current-revision step names the team on an open request (even after that step's approval) and while a destination request is in approved fulfillment (`409 team_has_open_requests`), and detaches linked items and destination requests once clear (E18, E51, E52).
- A declined approval item's category stays `in_review` (E15).
- Requests, calendar markers, Base work items, and a caller's own time blocks are paged; Board, Timeline, a project outline, personal buckets, and a filtered Explorer load every page, and an unfiltered cross-project outline offers "Load more work" (E20, E23, E24, E53, E56).
- Metric observations, watcher changes, rank, and edits under closed or archived projects follow their access and state rules; Explorer view limits hold (E4, E16, E22, E27, E28, E32, E34, E35, E47, E55).

## Must be fast

- No limit set.

## States to capture

- My work buckets (`All`/`Today`/`Upcoming`/`Overdue`/`Completed`), All Work Explorer (`List`/`Board`/`Timeline`), Project Controls (budget redacted vs granted), Handover readiness blockers, Release review blockers & confirmed snapshot, Item drawer with comments/approvals/blockers/time blocks, Requests Inbox/Catalog/Resubmit, and Guest restricted Requests screen.

## Traps

- `apps/web/src/modules/tasks/` contains both demo (`workShell/`) and live (`serverWork/`) UIs; live verification must target `serverWork/` and `serverRequests/`.
- `settings` and `teams` tabs disable live refresh so unsaved forms aren't clobbered, making stale `expectedVersion` 409 conflicts easy to hit.
