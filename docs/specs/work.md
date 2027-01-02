# Spec: Work management, requests, delivery, and catalog

Feature map: `docs/features/work.md`

## Problem and user

Teams plan and deliver projects, products, work items, sprints, releases, work requests, approvals, budgets, handovers, and outcomes inside Achilles Work and Requests. Private project and product visibility, explicit finance access, waiting relationships between items, optimistic locking, approval revisions, release readiness tokens, and team deletion guards keep one team's work from leaking into another's and keep approvals from going stale. This spec locks the positive, boundary, and negative rules for live Work and Requests.

## Scope

- Work items & collaboration (`/v1/work-items*`, `/v1/work-views*`, `/v1/work-captures`): creation, reading, editing, and archival, plus `bulk-edit`, `move`, `reparent`, `transition`, `links`, `rank`, comments, watchers, checklist/promote, history, images, item approval requests, and saved Work Explorer views.
- Delivery & Requests (`/v1/requests*`, `/v1/work-requests*`, `/v1/projects*`, `/v1/sprints*`, `/v1/handovers*`): service/work requests, multi-step approval decisions, resubmit/fulfill/resolve, milestones, target changes, budget & explicit `finance-access` ACL, risks, handovers, project archive/restore/reopen, and sprints.
- Catalog, Releases & Outcomes (`/v1/products*`, `/v1/product-areas*`, `/v1/features*`, `/v1/opportunities*`, `/v1/releases*`, `/v1/goals*`, `/v1/initiatives*`, `/v1/metrics*`, `/v1/observations*`): product catalog, discovery, release review/confirm snapshots, and outcome metrics.
- Work teams, rosters, connected resources, Base read-only source, calendar markers, and item time blocks.

## Not in scope

- Demo-only `workShell/` and `registryWork/` fixtures (this spec pins live Door 2 `serverWork/` and `serverRequests/` backed by `achilles-tasks`).
- AI copilot work generation and billing/invoicing outside project budget tracking.

## Decisions

- A non-member who is neither project lead nor owner gets `404 not_found` for private projects, their items, and private products. Org admins can read projectless items and ordinary projectless work requests. A goal is readable by its owner, when it has no linked project or product, or when at least one linked project or product is readable; otherwise it returns `404`.
- Finance administration requires an org admin who can read the project. Reading the budget additionally requires an explicit `project_budget_access` grant (even for org admins and project leads); admins cannot self-grant finance access (`403`), and `/controls` redacts `budget: null` and omits `budget_overrun` without a grant.
- Hierarchy depth is capped at 3 levels (`root -> child -> grandchild`), Epics cannot have parents, Approvals cannot have children, and the unified parent + `blockedBy` wait-graph rejects all cycles (`409 conflict`).
- Approval decisions prohibit self-approval (`403`) and reject stale step revisions (`409`); declining an `approval`-type work item leaves its category in `in_review`.
- Releases verify readiness (`POST /review`) across items, descendants, dependencies, and approvals, binding confirmation (`POST /confirm`) to an immutable `scope_hash` `reviewToken`.
- Base Work source (`/v1/base/sources/work/items*`) is read-only (`403 permission_denied` on all write verbs).

## Design

- Kind: `existing pattern`: the live `/tasks` (`ServerWork`: My work, All Work, Portfolio, Project, Product, Teams, Item drawer, Release view) and Requests (`ServerRequests`) screens in `apps/web/src/modules/tasks/` and `apps/web/src/modules/approvals/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | The destination team lead accepts a pending work request with an assignee → fulfillment is `in_progress` with a linked item in that assignee's My work and no separate creation history entry; comments and transitions are recorded; a separate resolve marks fulfillment `resolved` | verify |
| E2 | positive | The handover's named recipient accepts it (`closed`); a manager archives the project (`POST /archive` → `archived`) and restores it (`POST /restore` → `closed`, never `active`); the project lead or an org admin reopens it with a `reason` (`POST /reopen` → `active`) → each state transition enforces its precondition while keeping items intact | test |
| E3 | positive | A ready release is reviewed and confirmed unchanged (`POST /v1/releases/{id}/review` then `POST /confirm`) → the snapshot is saved | test |
| E4 | positive | Metric owner or project manager records an observation on a `closed` project metric → `201` | test |
| E5 | boundary | `POST /v1/work-items` repeats the same create key and payload with unchanged project and continued access → `201` replay of the first creation | test |
| E6 | boundary | Two writers `PATCH /v1/work-items/{id}` with `expectedVersion: 1` at the same moment → one succeeds (`200` v2) and the other returns `409 conflict` | test |
| E7 | boundary | Item hierarchy reaches depth 3 (`root -> child -> grandchild`) → succeeds; adding a fourth level → `409 conflict` | test |
| E8 | negative | Unauthenticated caller hits any `/v1/work-items*`, `/v1/projects*`, `/v1/products*`, `/v1/requests*`, or `/v1/releases*` route → returns `401 unauthenticated` | test |
| E9 | negative | A non-member admin who is neither lead nor owner opens a private project, an item under it, or a private product → `404 not_found` | test |
| E10 | positive | An assigned guest with project access edits the title of a live item → `200` | verify |
| E11 | negative | On a readable project, a guest or a lead/admin without finance access reads `/budget` → `403 permission_denied` | test |
| E12 | negative | A requester decides their own approval step → `403 permission_denied` | test |
| E13 | negative | A project is edited with `changes.name: null` → `400 invalid_request` | test |
| E14 | negative | Caller creates a wait-graph cycle (`A` parent of `B` and `B` blocked by `A`, or reparenting `A` under `B`) → `409 conflict` | test |
| E15 | positive | An approval-type work item is declined → its category stays `in_review` | test |
| E16 | negative | Caller adds a non-member of a private project as a watcher via `PUT /v1/work-items/{id}/watchers` → returns `409 conflict` | test |
| E17 | negative | Planned release item is `done` while a grandchild on a fully active path (no archived item in between) has an unapproved `work_approval_link` → `POST /v1/releases/{id}/review` returns `isReady: false` with `blocked_approval` and `reviewToken: null` | test |
| E18 | negative | A current-revision step names the team on a `pending` or `changes_requested` request → deletion returns `409 team_has_open_requests`, even after that step's approval | test |
| E19 | negative | An active project is archived directly without an accepted handover (`POST /archive`) → `409 conflict` | verify |
| E20 | boundary | Board, Timeline, a project outline, personal buckets, and a filtered Explorer open → every page loads so columns and bars stay complete | test |
| E21 | negative | A guest lists requests through the API → only readable requests reported by the guest are returned (an empty list when they have none) | test |
| E22 | negative | Caller adds a deactivated user as a watcher → returns `400 invalid_request` on `/userIds` | test |
| E23 | positive | `GET /v1/requests`, `/v1/work-calendar-markers`, and `/v1/base/sources/work/items` are listed → each returns one page as `{ data, nextCursor }` bounded by the route limit | test |
| E24 | positive | More time blocks are visible on an item than the page limit → `GET /v1/work-items/{id}/time-blocks` returns one page of the caller's own blocks with `nextCursor` | test |
| E25 | negative | A reviewed item or its project version, an active-path descendant, a dependency, an approval, a linked same-product feature or its decisions, or any opportunity of the product that is not released or archived changes before confirm → the token is invalidated (`409 conflict`) | test |
| E26 | positive | Comments, watcher changes, and ranking change alone before confirm → the reviewed snapshot still confirms | test |
| E27 | negative | An ordinary non-owner member records an observation on a project metric → `403 permission_denied` | test |
| E28 | negative | An authorized observer records an observation on an `archived` project metric or a `closed` goal metric → `409 conflict` | test |
| E29 | negative | `POST /v1/work-items` reuses the same create key with a changed title, with unchanged project and continued access → `409 conflict` | test |
| E30 | negative | `POST /v1/work-items/bulk-edit` on 100 items has one stale target (`expectedVersion` of item 50) → `409 conflict` and no item changes | test |
| E31 | negative | An authorized approver submits a fresh decision using a step from a prior revision → `409 conflict` | test |
| E32 | positive | `POST /rank` reorders an item → `204` with the item version unchanged | test |
| E33 | boundary | A second sprint is started for a project that already has an active sprint → `409 conflict` | test |
| E34 | negative | A saved Explorer view within the body limit exceeds depth `12` or `200` nodes → `400 invalid_request` | test |
| E35 | negative | An Explorer submission of `65,536` bytes is sent → `413 payload_too_large` (it exceeds the HTTP body limit) | test |
| E36 | negative | An item is reopened from `done` to `in_review` without a `reason` → `400 invalid_request` on `/reason` | test |
| E37 | negative | A `story` skips from `todo` to `done`, or an `epic`/`approval` item is transitioned manually → `409 conflict` | test |
| E38 | negative | An item with a parent or children, or an item in a `planned` release, is moved → `409 conflict` | test |
| E39 | negative | A guest changes an item's `assigneeId`, `teamId`, or archive status → `403 permission_denied` | test |
| E40 | negative | A guest moves an item → `403 permission_denied` | test |
| E41 | positive | A guest opens Requests → the restriction screen shows and no requests are fetched | verify |
| E42 | negative | A guest opens a single request or goal they cannot read → `404 not_found` | test |
| E43 | positive | A guest asks for mention candidates on an item → only participants are returned | verify |
| E44 | positive | A lead or admin without finance access reads `/controls` on a readable project → `200` with `budget: null` and no `budget_overrun` | test |
| E45 | negative | An org admin manages finance grants on a readable project → allowed; the same admin grants finance access to themself → `403 permission_denied` | test |
| E46 | negative | An item reader who can read the item but has no access to its sole pending approval reads the approval data and history → the data is empty, the history reason is null, and `isBlocked` is true | test |
| E47 | negative | An item's title is edited in a `closed` or `archived` project, or on an archived item → `409 conflict` | test |
| E48 | positive | An org admin opens a projectless item, or a projectless work request that is neither feedback on a private product nor an approval of an unreadable item → readable | test |
| E49 | positive | A non-guest member opens a goal they own, a goal with no linked project or product, or a goal with at least one readable linked project or product → readable; otherwise the goal → `404 not_found` | test |
| E50 | negative | An Org A member opens an Org B item or its time blocks → `404 not_found` | test |
| E51 | negative | The team is the destination of a request and deletion is attempted during approved fulfillment → `409 team_has_open_requests` until the request is resolved or cancelled | test |
| E52 | positive | A team with no blockers is deleted → `204` and linked items and destination requests are detached (`team_detached = true`) | test |
| E53 | boundary | An unfiltered cross-project outline opens → it fills to its initial threshold, then offers "Load more work" while pages remain | test |
| E54 | negative | A view is saved with `focusKind` or `focusId` in its filters → `400 invalid_request` | test |
| E55 | negative | Watchers are replaced with a valid user followed by a deactivated user → `400` on `/userIds` and the previous watchers stay | test |
| E56 | positive | Two members can read the same item → neither sees the other's time blocks | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E8, E9, E11, E12, E16, E21, E22, E42, E44, E45, E48, E49, E50, E56 |
| Bad input: empty, too long, missing, null | E7, E13, E22, E34, E35, E36, E54, E55 |
| Same moment: twice, or two people at once | E5, E6, E18, E29, E30, E31, E51, E52 |
| Data loss: erased, half done, not undoable | E2, E3, E5, E18, E19, E47, E52 |
| Load: a tenant with 100,000 of these | E5, E7, E20, E23, E24 |

## Limits

- Pagination: `limit` default `50`, min `1`, clamped max `100`; `Idempotency-Key` max `128` bytes; `expectedVersion >= 1`.
- Work items: title `1..=160`, description `<= 20,000`, acceptance `<= 10,000`, reason `1..=500`, labels `<= 50` (`1..=60` each), checklist `<= 100` (`1..=160` each), images `<= 20` on create / `100` total, comments `1..=10,000` (`<= 20` attachments, `<= 50` mentions), watchers `<= 200`, bulk-edit `1..=100`, links `<= 200`/array, hierarchy depth `<= 3`.
- Explorer AST: max depth `12`, `200` nodes, `3` order keys, `2` group keys, `65,536` bytes JSON in the validator. Over HTTP the `16 KiB` body limit applies first (`413 payload_too_large`).
- Requests: title `1..=160`, description `<= 4,000`, max `20` approver steps.
- Sprints & Releases: max `1` active sprint per project, max `500` items per sprint/release, release `reviewToken` `1..=128` chars.
- Time blocks: title `1..=200`, allowlisted IANA `timeZone`, duration `1..=10,080` whole minutes.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | negative | Explicit approvers naming the reporter, a guest, or an empty list on a service with a default approval step → refused with `400` | test |
| P2 | positive | A work approval is resubmitted → it keeps the work item it was created for | test |
| P3 | negative | A work item field declared numeric is given an object value on create or edit → refused with `400 invalid_request` | test |
| P4 | negative | An active in-org watcher who cannot read a projectless item is added → refused with `409 conflict` | test |
| P5 | positive | A new child item is added to an Epic through capture → the Epic status is recalculated at once | test |
| P6 | negative | Archiving a release item, an unfinished child, an unresolved dependency, or an item above a missing approval → the release gate is never cleared; review returns no token and confirm refuses an old token | test |
| P8 | positive | A page of requests, calendar markers, Base work items, or time blocks is returned → the page is built without reading every candidate row first | test |
| P9 | positive | One time block is reconciled while another member edits an unrelated work item → the edit is not made to wait | test |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
