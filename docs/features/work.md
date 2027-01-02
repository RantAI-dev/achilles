# Work management, requests, delivery, and catalog

Users intake requests and approvals, triage and deliver work items across projects, products, sprints, and releases, track controls/budgets/handovers, and organize personal tasks in My work.

- Where: Left rail > Work (`/tasks`: My work, All Work, Portfolio, Project, Product, Teams, Item drawer) and Requests (`ServerRequests`: Inbox, Team inbox, Approvals, Submitted, Catalog)
- Shortcut: Work outline `ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`; comment submit `Ctrl+Enter`/`Cmd+Enter`; Requests tabs `ArrowLeft`/`ArrowRight`/`Home`/`End`; Sprints inline create `Escape`
- Spec: docs/specs/work.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `tasks` and `approvals` capabilities enabled and seeded projects, teams, and users (owner/admin, project lead, member, guest, plus a second org for isolation).

## Must be true

- Submitting a work request, triaging/approving it into a work item, assigning/transitioning it, and viewing it in My work works end to end without leaking restricted approval details or budgets (E1, E11, E12).
- Private projects/products/items/requests/goals/releases return `404` to non-members (including non-member org admins) and cross-org callers; guests have strictly scoped access and cannot use Requests or finance (E8, E9, E10).
- Hierarchy depth (`<= 3`), unified parent+blocker cycle checks, transition rules (`story` cannot skip to `done`), optimistic locking (`expectedVersion`), idempotent creates, and atomic bulk-edit hold cleanly (E5, E6, E7, E13, E14).
- Project handover -> archive -> restore (`closed`) -> reopen (`active`) and Release review -> `scope_hash` token -> confirm (blocking on grandchild approvals or archived items) protect delivery integrity (E2, E3, E17, E19).
- Team deletion blocks on open requests (`409 team_has_open_requests`) and detaches finished work cleanly (E18).
- Declined approval items reach `declined`, request creation blocks self/guest/0-step approvals, resubmits cannot overwrite `workItemId`, watchers enforce visibility, and `GET` endpoints stay read-only and bounded (E15, E16, E20).

## Must be fast

- Opening My work, Project work, Requests inbox, or an item drawer completes within 1 s locally; `GET` routes must not acquire org-wide write locks or load unbounded org tables into memory (E20).

## States to capture

- My work buckets (`Today`/`Upcoming`/`Overdue`/`Completed`), All Work Explorer (`List`/`Board`/`Timeline`/`Calendar`), Project Controls (budget redacted vs granted), Handover readiness blockers, Release review blockers & confirmed snapshot, Item drawer with comments/approvals/blockers/time blocks, Requests Inbox/Catalog/Resubmit, and Guest restricted Requests screen.

## Traps

- `apps/web/src/modules/tasks/` contains both demo (`workShell/`) and live (`serverWork/`) UIs; live verification must target `serverWork/` and `serverRequests/`.
- `settings` and `teams` tabs disable live refresh so unsaved forms aren't clobbered, making stale `expectedVersion` 409 conflicts easy to hit.
- Known bugs from code audit: declined `approval` items get stuck in `in_review` (`approvals.rs:451-457`); `POST /v1/requests` allows self-nomination, guest approvers, and 0-step deadlocks (`requests.rs:856-890`); `replace_watchers` skips team/company/projectless checks; resubmit can overwrite `answers.workItemId`; `fieldValues` has no server validation; `work-captures` skips Epic category recompute; archived `done` items pass Release review; `GET /time-blocks` acquires the org-wide write advisory lock; several list routes do unbounded `SELECT`s and frontend `useAllPages` drains all pages.
