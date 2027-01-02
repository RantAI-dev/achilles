# Spec: Contacts directory and external connections

Feature map: `docs/features/contacts.md`

## Problem and user

Users browse their organization directory, department org chart, teams, user groups, member profiles with live availability and working hours, and manage cross-organization external contacts (`pending`, `accepted`, `blocked`). Because Contacts spans org-scoped directory privacy, guest isolation, bilateral external contact requests, anti-enumeration shadow rows, and `ext_dm` teardown, bugs at the edges cause cross-org email leaks, stuck dead shadow rows after unblock, TOCTOU races letting blocked peers send `ext_dm` messages, or main-thread freezes at large org sizes. This spec locks the positive, boundary, and negative rules for live Contacts.

## Scope

- Organization directory (`/v1/contacts/directory`, `/v1/contacts/directory/{userId}`) and member profile browsing (`ContactProfilePanel` and floating `ProfileCard` + `GET /v1/calendar/availability/{userId}`).
- Read-only org browsing of departments (`/v1/departments`), org chart, teams (`/v1/teams*`), and user groups (`/v1/user-groups*`) from Contacts (admin CRUD is covered in `docs/specs/org-admin.md`).
- External contact connections (`/v1/contacts/external`, `/accept`, `/block`, `DELETE /v1/contacts/external/{id}`): incoming/outgoing pending, accepted, blocked, and `ext_dm`/call teardown on removal or block.

## Not in scope

- Admin user invites, deactivation, and department/team/group CRUD (covered in `docs/specs/org-admin.md`).
- External DM messaging protocol and cross-org ringing calls (covered in `docs/specs/chat.md` and `docs/specs/calls.md`).
- AI agents list tab (gated on `agents` capability, demo/future wave).

## Decisions

- Directory endpoints (`/v1/contacts/directory*`) return only `active` org members (`deactivated_at IS NULL`); guests see **only themselves** with `managerId`, `teamIds`, `departmentId`, `jobTitle`, `timeZone`, and `workingHours` stripped, receive `404 not_found` on any other `userId`, and receive `403 permission_denied` on `/v1/departments*`, `/v1/teams*`, `/v1/user-groups*`, `/v1/contacts/external*`, and `/v1/calendar/availability/*`.
- `POST /v1/contacts/external` protects against cross-org email enumeration by returning identical `202 Accepted` responses (`contact: null`) for unknown emails, invited/deactivated/guest targets, blocked targets, and real active external users (capped at `MAX_OUTGOING_PENDING = 100` per user -> `409 conflict`), while auto-accepting (`200 OK`) when a matching incoming pending request already exists.
- Simultaneous mutual external contact requests and accept-vs-cancel races serialize via symmetric `pg_advisory_xact_lock(pair_key(A, B))`.
- Removing or blocking an accepted external contact ends any active `ext_dm` call (`calls.contact_closed`) and blocks future `ext_dm` writes (`403 permission_denied`) while preserving read-only `ext_dm` history (`200 OK`).
- Calendar availability (`GET /v1/calendar/availability/{userId}`) returns real status (`ooo > in_meeting > busy > available`) only for self or teammates sharing a team, and `200 { status: "unknown" }` for non-teammates, deactivated users, or other orgs.

## Design

- Kind: `existing pattern`: the live `/contacts` sidebar (`Everyone`, `External`, `Departments`, `Teams`, `Groups`), `PeopleList`, `OrgChartView`, `ExternalContactsTab`, `ContactProfilePanel`, and floating `ProfileCard` in `apps/web/src/modules/contacts/` and `apps/web/src/components/profile/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member opens `/contacts`, switches across Everyone, Departments/Org chart, Teams, and Groups, clicks a colleague to open `ContactProfilePanel`, and views their department, manager, teams, working hours, and live availability → directory lists active members, profile opens cleanly on desktop/tablet/phone, and Escape restores focus to the opening row | verify |
| E2 | positive | User A in Org 1 sends an external contact request (`POST /v1/contacts/external`) to User B in Org 2, User B sees it in `Wants to connect` and accepts (`POST .../accept`), then later removes or blocks User A → A receives `202` (`contact: null`), B's accept returns `200` (`status: "accepted"`), and removing/blocking closes any active `ext_dm` call and blocks future `ext_dm` writes (`403`) while preserving read-only `ext_dm` history (`200`) | verify |
| E3 | positive | User A and User B simultaneously send `POST /v1/contacts/external` to each other's email → symmetric pair advisory lock serializes them without deadlock: first commits `202` pending and second sees incoming pending and auto-accepts `200` so both end with 1 `accepted` row | test |
| E4 | positive | Non-guest A calls `GET /v1/calendar/availability/{B}` for a teammate vs a non-teammate, deactivated user, or Org B user → teammate receives real precedence status (`ooo > in_meeting > busy > available`); non-teammate/deactivated/other-org receives `200 { userId, status: "unknown" }` | test |
| E5 | boundary | `GET /v1/contacts/directory?limit=201` (or `i64` overflow) vs `limit=0`, malformed `cursor`, or bad `status`/`direction` on `/v1/contacts/external` → `limit > 200` clamps silently to `200`; `limit <= 0`, bad cursor, or bad filter enum return `400 invalid_request` reporting invalid fields together | test |
| E6 | boundary | User sends 100 outgoing pending external contact requests → 100th succeeds (`202`, including shadow rows), 101st returns `409 conflict` (`MAX_OUTGOING_PENDING = 100`) | test |
| E7 | boundary | User A cancels `DELETE /v1/contacts/external/{outId}` while User B accepts `POST /v1/contacts/external/{inId}/accept` concurrently → symmetric pair advisory lock serializes them cleanly (either A cancels first -> `204` + B gets `404`, or B accepts first -> `200` then A deletes accepted pair -> `204` and fires `pair_closed`) | test |
| E8 | negative | Unauthenticated caller hits `/v1/contacts/directory*`, `/v1/contacts/external*`, `/v1/departments`, `/v1/teams`, `/v1/user-groups`, or `/v1/calendar/availability/*` → returns `401 unauthenticated` | test |
| E9 | negative | Active `guest` calls `GET /v1/contacts/directory`, `GET /v1/contacts/directory/{colleague}`, or any `/v1/departments*`, `/v1/teams*`, `/v1/user-groups*`, `/v1/contacts/external*`, or `/v1/calendar/availability/*` route → directory returns only `[self]` with stripped org fields, other user returns `404`, and all other routes return `403 permission_denied` (before UUID validation on availability) | verify |
| E10 | negative | Org A member calls `GET /v1/contacts/directory/{orgBUser}`, `GET /v1/teams/{orgBTeam}`, `GET /v1/user-groups/{orgBGroup}/members`, or `accept`/`block`/`DELETE` on another user's or another org's external contact row → returns `404 not_found` | test |
| E11 | negative | User calls `POST /v1/contacts/external` with malformed email (`"nope"`, `"a@b\n"`, >254 bytes) or own email, or sends unknown JSON fields (`deny_unknown_fields`), or passes non-UUID path params, or sends >16 KiB body → returns `400 invalid_request` or `413 payload_too_large` | test |
| E12 | negative | User calls `POST /v1/contacts/external` with an active same-org colleague's email, or calls `accept`/`block` on an outgoing pending row, or calls `block` on an already-blocked row, or accepts a pending request from a now-deactivated user → returns `409 conflict` | test |
| E13 | negative | Attacker probes `POST /v1/contacts/external` with unknown, invited, deactivated, guest, or blocking-target emails → all return identical `202 Accepted` (`contact: null`) without creating recipient rows or leaking cross-org account existence | test |
| E14 | negative | User A requests B, B blocks A, A retries while blocked, and B later unblocks A → unblocking must not leave A permanently trapped on a dead shadow row when A sends a new request | test |
| E15 | negative | Multi-org user whose oldest membership is `guest` (or caller's org) and who holds an active non-guest membership in Org Y receives an external contact request → request resolves to their eligible active Org Y membership instead of silently dropping to a dead shadow row | test |
| E16 | negative | Admin deactivates a user who is an org member or an accepted external peer → deactivated org member immediately disappears from `GET /v1/contacts/directory*` (`404`), `GET /v1/user-groups/{id}/members`, and `Department.headId` (`null`), and deactivated external peers no longer appear as active connected contacts | test |
| E17 | negative | External contact removal or block races an in-flight `ext_dm` send or `ext_dm` creation → `is_ext_dm_send_allowed` is enforced inside the write transaction so no message commits after removal/block (`403 permission_denied`) | test |
| E18 | boundary | Org with 100,000 directory users and 1,000 departments loads `/contacts`, searches people, or paginates external contacts → avoids O(N_users × N_departments) client count loops, unvirtualized 100k DOM rendering, eager full-directory `fetchAllPages` downloads, and send-delete-repeat external request spam without rate limits | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E4, E8, E9, E10, E13, E17 |
| Bad input: empty, too long, missing, null | E5, E11, E12 |
| Same moment: twice, or two people at once | E3, E7, E17 |
| Data loss: erased, half done, not undoable | E2, E14, E15, E16 |
| Load: a tenant with 100,000 of these | E5, E6, E18 |

## Limits

- HTTP body limit: `16 KiB` (`413 payload_too_large`).
- List pagination across directory, departments, teams, user groups, and external contacts: default `limit = 50`, min `1`, clamped max `200`; keyset by ascending UUID.
- External contact outgoing pending cap: `MAX_OUTGOING_PENDING = 100` per `(org_id, user_id)` (`409 conflict`).
- Email validation: trimmed `3..=254` chars / NFKC+lowercase `<= 254` bytes, single `@`, no control or whitespace chars.
- Profile fields: `jobTitle` `0..=120` chars, `timeZone` from 597-entry IANA allowlist (`<= 64` chars), `workingHours` ISO days `1..=7`, `00:00..24:00` with `start < end`.

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
