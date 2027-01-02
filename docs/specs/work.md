# Spec: Work management, requests, delivery, and catalog

Feature map: `docs/features/work.md`

## Problem and user

Teams plan and deliver projects, products, work items, sprints, releases, work requests, approvals, budgets, handovers, and outcomes inside Achilles Work and Requests. Because Work spans 155 org-scoped endpoints with PostgreSQL RLS, private project/product visibility, explicit finance ACLs, unified parent/blocker wait graphs, optimistic locking, approval revisions, release readiness tokens, and team deletion guards, bugs at the edges cause stuck approvals, leaked financial or private data, broken hierarchy invariants, or org-wide lock contention. This spec locks the positive, boundary, and negative rules for live Work and Requests.

## Scope

- Work items & collaboration (`/v1/work-items*`, `/v1/work-views*`, `/v1/work-captures`): CRUD, `bulk-edit`, `move`, `reparent`, `transition`, `links`, `rank`, comments, watchers, checklist/promote, history, images, item approval requests, and saved Work Explorer views.
- Delivery & Requests (`/v1/requests*`, `/v1/work-requests*`, `/v1/projects*`, `/v1/sprints*`, `/v1/handovers*`): service/work requests, multi-step approval decisions, resubmit/fulfill/resolve, milestones, target changes, budget & explicit `finance-access` ACL, risks, handovers, project archive/restore/reopen, and sprints.
- Catalog, Releases & Outcomes (`/v1/products*`, `/v1/product-areas*`, `/v1/features*`, `/v1/opportunities*`, `/v1/releases*`, `/v1/goals*`, `/v1/initiatives*`, `/v1/metrics*`, `/v1/observations*`): product catalog, discovery, release review/confirm snapshots, and outcome metrics.
- Work teams, rosters, connected resources, Base read-only source, calendar markers, and item time blocks.

## Not in scope

- Demo-only `workShell/` and `registryWork/` fixtures (this spec pins live Door 2 `serverWork/` and `serverRequests/` backed by `achilles-tasks`).
- AI copilot work generation and billing/invoicing outside project budget tracking.

## Decisions

- Every endpoint is org-scoped via `OrgCaller` and PostgreSQL RLS (`achilles.work_org`); private projects, products, items, requests, outcomes, and releases return `404 not_found` to non-members (including non-member org admins).
- Project budget and finance access require an explicit `project_budget_access` grant (even for org admins and project leads); admins cannot self-grant finance access (`403`), and `/controls` redacts `budget: null` and omits `budget_overrun` without a grant.
- Hierarchy depth is capped at 3 levels (`root -> child -> grandchild`), Epics cannot have parents, Approvals cannot have children, and the unified parent + `blockedBy` wait-graph rejects all cycles (`409 conflict`).
- Approval decisions prohibit self-approval (`403`) and reject stale step revisions (`409`); declining an `approval`-type work item must move it to `declined` (not leave it stuck in `in_review`), and `POST /v1/requests` must reject self-nomination, guest approvers, and 0-step deadlocked requests.
- Releases verify readiness (`POST /review`) across items, descendants, dependencies, approvals, and archived state, binding confirmation (`POST /confirm`) to an immutable `scope_hash` `reviewToken`.
- Base Work source (`/v1/base/sources/work/items*`) is strictly read-only (`403 permission_denied` on all write verbs).

## Design

- Kind: `existing pattern`: the live `/tasks` (`ServerWork`: My work, All Work, Portfolio, Project, Product, Teams, Item drawer, Release view) and Requests (`ServerRequests`) screens in `apps/web/src/modules/tasks/` and `apps/web/src/modules/approvals/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member submits a work request in Requests, team lead triages/approves it into a work item, assigns/comments/transitions it across categories, and views it in My work → request resolves with linked result item, item appears in My work, and history/comments record every step | verify |
| E2 | positive | Project manager accepts a handover (`closed`), archives the project (`POST /archive` -> `archived`), restores it (`POST /restore` -> `closed`, never `active`), and reopens it with a `reason` (`POST /reopen` -> `active`) → each state transition enforces its precondition while keeping items intact | test |
| E3 | positive | Product manager runs `POST /v1/releases/{id}/review` on a ready release, receives a `reviewToken`, and confirms with `POST /confirm` → release locks its immutable snapshot; any mutation to an item, descendant, dependency, or opportunity before confirm invalidates the token (`409 conflict`) | test |
| E4 | positive | Metric owner or project manager records an observation on a `closed` project metric -> `201 Created`, while a random project member gets `403 permission_denied` and an `archived` project or `closed` goal metric returns `409 conflict` | test |
| E5 | boundary | `POST /v1/work-items` repeats an `Idempotency-Key` with identical payload vs altered `title`, and `POST /v1/work-items/bulk-edit` updates 1..=100 items where item #50 has a stale `expectedVersion` → identical key replays `201` (rechecked against current ACL), altered key returns `409 conflict`, and stale bulk-edit rolls back atomically with zero rows changed | test |
| E6 | boundary | Two writers concurrently `PATCH /v1/work-items/{id}` with `expectedVersion: 1`, or an approver submits a decision on a rev-1 `stepId` after reporter resubmits rev-2 → one `PATCH` wins (`200` v2) and the loser gets `409 conflict`; stale `stepId` returns `409 conflict`; `POST /rank` succeeds `204` without bumping `version` | test |
| E7 | boundary | Item hierarchy hits depth 3 (`root -> child -> grandchild`), sprint count hits 1 active per project, and saved Work Explorer AST hits depth 12 / 200 nodes / 65536 bytes → exact limits succeed; adding a 4th level, starting a 2nd active sprint, or exceeding AST bounds returns `409` or `400` | test |
| E8 | negative | Unauthenticated caller hits any `/v1/work-items*`, `/v1/projects*`, `/v1/products*`, `/v1/requests*`, or `/v1/releases*` route → returns `401 unauthenticated` | test |
| E9 | negative | Non-member org admin accesses a private project, product, item, request, goal, or release, OR Org A member accesses Org B's item or time blocks → returns `404 not_found` (enforced by query + PG RLS) | test |
| E10 | negative | Guest assigned to a non-company project item edits `title` (`200`) vs tries to change `assigneeId`, `teamId`, `isArchived`, move the item, open Requests, or read/write finance/outcomes → disallowed writes/modules return `403 permission_denied`; mention-candidates returns only participants; Base Work writes return `403` | verify |
| E11 | negative | Project lead or org admin without `project_budget_access` calls `GET /v1/projects/{id}/budget` or `/controls`, or admin calls `PUT /v1/projects/{id}/finance-access/{selfId}` → `/budget` and self-grant return `403 permission_denied`; `/controls` returns `200` with `budget: null` and `"budget_overrun"` omitted | test |
| E12 | negative | Requester decides their own approval step (`403`), or an item reader who is not reporter/approver/project-manager reads `/approval-requests` and `/history` → self-decision returns `403 permission_denied`; non-party reader sees empty `data` and redacted `reason: null` while `isBlocked: true` still holds | test |
| E13 | negative | Caller submits unknown JSON fields (`deny_unknown_fields`), explicit `null` on required fields (`changes.name: null`), `focusKind`/`focusId` in saved-view filters, invalid date (`9999-99-99`), or arbitrary invalid `fieldValues` / non-`explorer` filters → returns `400 invalid_request` without crashing PG casts | test |
| E14 | negative | Caller creates a unified wait-graph cycle (`A` parent of `B` + `B` blockedBy `A`, or reparent `A` under `B`), jumps `story` `todo -> done`, transitions `done -> in_review` without `reason`, transitions an `epic`/`approval`, or moves an item with parent/children or in a `planned` release → returns `409 conflict` (or `400` missing `/reason`) | test |
| E15 | negative | Approval-type work item is declined, OR caller calls `POST /v1/requests` with self-nomination, guest approver, empty `approvers: []` on approval service, or `approvers` on `work_request`, OR resubmits a `work_approval` trying to overwrite `answers.workItemId` → declined approval item transitions to `declined` (never stuck in `in_review`), invalid request approval config is rejected (`400`), and resubmit preserves system-bound `workItemId`/`workItemKey` | test |
| E16 | negative | Caller adds a guest or outsider as a watcher via `PUT /v1/work-items/{id}/watchers`, captures a child under a `done` Epic via `POST /v1/work-captures`, or plans/confirms an individually archived item in a Release → unauthorized watcher is refused (`400`/`403`), Epic category recomputes on capture, and archived items are excluded/blocked from releases (`409`) | test |
| E17 | negative | Planned release item is `done` while a grandchild has an unapproved `work_approval_link` → `POST /v1/releases/{id}/review` returns `isReady: false` with `blocked_approval` and `reviewToken: null` | test |
| E18 | negative | Admin deletes a team with an open Work request or active approval step (`pending`, `changes_requested`, or unfulfilled `approved`) → returns `409 team_has_open_requests`; once finished, team deletion succeeds (`204`) and marks `team_detached = true` on items and finished requests | test |
| E19 | negative | Active project is archived directly without accepted handover (`POST /archive`), or archived/closed context item is mutated → returns `409 conflict` | verify |
| E20 | boundary | Org with 100,000 work items/requests paginates `/v1/work-items`, `/v1/requests`, `/v1/base/sources/work/items`, `/v1/work-calendar-markers`, and `/v1/work-items/{id}/time-blocks` → `GET` routes never acquire org-wide write locks or execute unbounded full-table `SELECT`s into RAM, timestamp/title cursors match SQL sort order without float64/collation drift, and frontend avoids draining 100% of pages into browser memory | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E8, E9, E10, E11, E12, E16 |
| Bad input: empty, too long, missing, null | E7, E13, E15 |
| Same moment: twice, or two people at once | E5, E6, E18 |
| Data loss: erased, half done, not undoable | E2, E3, E5, E15, E18, E19 |
| Load: a tenant with 100,000 of these | E5, E7, E20 |

## Limits

- Pagination: `limit` default `50`, min `1`, clamped max `100`; `Idempotency-Key` max `128` bytes; `expectedVersion >= 1`.
- Work items: title `1..=160`, description `<= 20,000`, acceptance `<= 10,000`, reason `1..=500`, labels `<= 50` (`1..=60` each), checklist `<= 100` (`1..=160` each), images `<= 20` on create / `100` total, comments `1..=10,000` (`<= 20` attachments, `<= 50` mentions), watchers `<= 200`, bulk-edit `1..=100`, links `<= 200`/array, hierarchy depth `<= 3`.
- Explorer AST: max depth `12`, `200` nodes, `3` order keys, `2` group keys, `65,536` bytes JSON (text parser and server limits should align).
- Requests: title `1..=160`, description `<= 4,000`, max `20` approver steps.
- Sprints & Releases: max `1` active sprint per project, max `500` items per sprint/release, release `reviewToken` `1..=128` chars.
- Time blocks: title `1..=200`, allowlisted IANA `timeZone`, duration `1..=10,080` whole minutes.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
