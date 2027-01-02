# Spec: Contacts directory and external connections

Feature map: `docs/features/contacts.md`

## Problem and user

Users browse their organization directory, department org chart, teams, user groups, and member profiles with live availability and working hours, and manage cross-organization external contacts (`pending`, `accepted`, `blocked`). Directory privacy, guest isolation, bilateral external contact requests, and `ext_dm` teardown keep one organization's people from leaking into another's and keep removed contacts from writing. This spec locks the positive, boundary, and negative rules for live Contacts.

## Scope

- Organization directory (`/v1/contacts/directory`, `/v1/contacts/directory/{userId}`) and member profile browsing (`ContactProfilePanel` and floating `ProfileCard` + `GET /v1/calendar/availability/{userId}`).
- Read-only org browsing of departments (`/v1/departments`), org chart, teams (`/v1/teams*`), and user groups (`/v1/user-groups*`) from Contacts, plus managing a team for its lead or an org admin (admin CRUD is covered in `docs/specs/org-admin.md`).
- External contact connections (`/v1/contacts/external`, `/accept`, `/block`, `DELETE /v1/contacts/external/{id}`): incoming/outgoing pending, accepted, blocked, and `ext_dm`/call teardown on removal or block.

## Not in scope

- Admin user invites, deactivation, and department/team/group CRUD (covered in `docs/specs/org-admin.md`).
- External DM messaging protocol and cross-org ringing calls (covered in `docs/specs/chat.md` and `docs/specs/calls.md`).
- AI agents list tab (gated on `agents` capability, demo/future wave).

## Decisions

- Directory endpoints (`/v1/contacts/directory*`) return only `active` org members (`deactivated_at IS NULL`); guests see **only themselves** with `managerId`, `teamIds`, `departmentId`, `timeZone`, and `workingHours` empty and an empty `jobTitle`, receive `404 not_found` on any other `userId`, and receive `403 permission_denied` on `/v1/departments*`, `/v1/teams*`, `/v1/user-groups*`, `/v1/contacts/external*`, and `/v1/calendar/availability/*`.
- `POST /v1/contacts/external` protects against cross-org email enumeration by returning the same-shaped `202 Accepted` response (`contact: null`) for unknown emails, targets with no eligible membership, people who blocked the sender, and real active external users (capped at `MAX_OUTGOING_PENDING = 100` per user in one organization -> `409 conflict`), while auto-accepting (`200 OK`) when a matching incoming pending request already exists.
- Simultaneous mutual external contact requests and accept-vs-cancel races settle one way or the other and never deadlock or leave a half-written pair.
- Removing or blocking an accepted external contact refuses new messages, reactions, pins, cards, and buzzes in that `ext_dm` with `403 permission_denied`, while the read marker and buzz acknowledgement still work and read-only `ext_dm` history stays readable (`200`). Their live DM call ends when the deferred closure runs on a still-disconnected pair.
- Calendar availability (`GET /v1/calendar/availability/{userId}`) returns real status (`ooo > in_meeting > busy > available`) only for self or teammates sharing a team, and `200 { status: "unknown" }` for non-teammates, deactivated users, or other orgs.

## Design

- Kind: `existing pattern`: the live `/contacts` sidebar (`Everyone`, `External`, `Departments`, `Teams`, `Groups`), `PeopleList`, `OrgChartView`, `ExternalContactsTab`, `ContactProfilePanel`, and floating `ProfileCard` in `apps/web/src/modules/contacts/` and `apps/web/src/components/profile/`.

## Examples of done

One row is one situation and what must then be true. The id is never reused: tests name it.
Kind is positive, boundary or negative. Checked by is `test` (the gate runs it), `verify` (a flow
drives the running product and keeps what it saw) or `person` (the owner looks; for taste only).

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | Member opens `/contacts`, switches across Everyone, Departments/Org chart, Teams, and Groups, clicks a colleague to open `ContactProfilePanel`, and views their department, manager, teams, and working hours → directory lists active members, the profile opens on desktop/tablet/phone, and Escape restores focus to the opening row | verify |
| E2 | positive | User A in Org 1 sends an eligible external contact request to User B in Org 2 (`POST /v1/contacts/external`) → `202` with `contact: null` | verify |
| E3 | positive | User A and User B simultaneously send `POST /v1/contacts/external` to each other's email → the pair settles without deadlock: first commits `202` pending and second sees incoming pending and auto-accepts `200` so both end with 1 `accepted` row | test |
| E4 | positive | Non-guest A calls `GET /v1/calendar/availability/{B}` for a teammate vs a non-teammate, deactivated user, or Org B user → teammate receives real precedence status (`ooo > in_meeting > busy > available`); non-teammate/deactivated/other-org receives `200 { userId, status: "unknown" }` | test |
| E5 | boundary | `GET /v1/contacts/directory?limit=201` (or a positive integer overflow) → the limit is capped at `200` | test |
| E6 | boundary | In one organization, the 100th distinct outgoing pending request is sent → it succeeds (`202`, even to an unknown address); the next new pending request returns `409 conflict` | test |
| E7 | boundary | User A cancels `DELETE /v1/contacts/external/{outId}` while User B accepts `POST /v1/contacts/external/{inId}/accept` at the same moment → the pair settles one way or the other (either A cancels first -> `204` + B gets `404`, or B accepts first -> `200` then A deletes the accepted pair -> `204` and starts closure of the pair's live DM call) | test |
| E8 | negative | Unauthenticated caller hits `/v1/contacts/directory*`, `/v1/contacts/external*`, `/v1/departments`, `/v1/teams`, `/v1/user-groups`, or `/v1/calendar/availability/*` → returns `401 unauthenticated` | test |
| E9 | negative | A guest lists the directory (`GET /v1/contacts/directory`) → the page contains only themself, with empty `teamIds` and null manager, department, timezone, and working-hour values | verify |
| E10 | negative | Org A member calls `GET /v1/contacts/directory/{orgBUser}`, `GET /v1/teams/{orgBTeam}`, `GET /v1/user-groups/{orgBGroup}/members`, or `accept`/`block`/`DELETE` on another user's or another org's external contact row → returns `404 not_found` | test |
| E11 | negative | User sends a malformed or own email, an email over 254 normalized bytes, or unknown request fields to `POST /v1/contacts/external` → `400 invalid_request` | test |
| E12 | negative | User calls `POST /v1/contacts/external` with the email of a person who is an active member of the sender's organization in any membership, or calls `accept`/`block` on an outgoing pending row, or calls `block` on an already-blocked row, or accepts a pending request from a now-deactivated user → returns `409 conflict` | test |
| E13 | negative | Below the cap, a fresh request to an unknown address, an external person with no eligible membership, or someone who blocked the sender (`POST /v1/contacts/external`) → the same `202` shape with `contact: null` and no incoming row created | test |
| E15 | positive | A fresh unblocked request goes to an eligible person who is not active in the sender's organization → the incoming request goes to their oldest active membership (by creation time, then organization) | test |
| E16 | negative | A department head is deactivated → their directory detail returns `404`, they are omitted from directory and active group member lists, and their department returns `headId: null` | test |
| E19 | positive | A guest opens Collaborators → non-guest coworkers in their available people list who share a chat conversation, a visible space (as member or manager), or a visible non-archived project (as lead or member) are listed, and guests are hidden | verify |
| E20 | negative | A fresh request goes to a person whose oldest active membership (by creation time, then organization) is a guest membership → no incoming request is created in any organization | test |
| E21 | negative | The sender already has an accepted or blocked connection with the address → a fresh request returns `409 conflict` | test |
| E22 | positive | User B accepts an incoming external contact request (`POST .../accept`) → `200` with `status: "accepted"` | test |
| E23 | negative | After removal or block, new messages, reactions, pins, cards, and buzzes are sent in that `ext_dm` → each returns `403 permission_denied` | test |
| E24 | positive | After removal or block, the `ext_dm` is read, its read marker is sent, and an existing buzz is acknowledged → all still work and history remains readable (`200`) | test |
| E25 | negative | Removal or block is processed while the pair's live DM call is active and the pair is still disconnected → the call ends (`conversation_closed`) | verify |
| E26 | negative | `GET /v1/contacts/directory?limit=0` (or negative) or a malformed `cursor` is sent → `400 invalid_request` | test |
| E27 | negative | A bad `status` or `direction` filter is sent to `/v1/contacts/external` → `400 invalid_request` listing all invalid fields | test |
| E28 | negative | A malformed contact ID is used on an external contact route → `400 invalid_request` | test |
| E29 | negative | An external contact request over `16 KiB` is sent → `413 payload_too_large` | test |
| E30 | negative | A guest opens a colleague's directory detail (`GET /v1/contacts/directory/{colleague}`) → `404 not_found` | test |
| E31 | negative | A guest lists departments, teams, user groups, or external contacts → `403 permission_denied` | test |
| E32 | negative | A guest requests availability (`GET /v1/calendar/availability/*`), even with a malformed user ID → `403 permission_denied` before UUID validation | test |
| E33 | negative | Blocking an accepted contact fails while scheduling call closure → both sides remain connected | test |
| E34 | boundary | With 100 pending requests, the sender repeats one pending address → `202` with the same request ID and no additional pending request | test |
| E35 | negative | The requester becomes a guest before acceptance → acceptance returns `409 conflict` | test |

## Risks

What each risk means for this feature: the examples that settle it, or `none:` and why it cannot happen.

| Risk | Answer |
|---|---|
| Access: who may not, and another tenant | E4, E8, E9, E10, E13, E20, E21, E23, E30, E31, E32, E35 |
| Bad input: empty, too long, missing, null | E5, E11, E12, E26, E27, E28, E29 |
| Same moment: twice, or two people at once | E3, E7 |
| Data loss: erased, half done, not undoable | E16, E24, E33, E34 |
| Load: a tenant with 100,000 of these | E5, E6 |

## Limits

- HTTP body limit: `16 KiB` (`413 payload_too_large`).
- List pagination across directory, departments, teams, user groups, and external contacts: default `limit = 50`, min `1`, clamped max `200`; keyset by ascending UUID.
- External contact outgoing pending cap: `MAX_OUTGOING_PENDING = 100` per `(org_id, user_id)` (`409 conflict`).
- Email validation: trimmed `3..=254` chars / NFKC+lowercase `<= 254` bytes, single `@`, no control or whitespace chars.
- Profile fields: `jobTitle` `0..=120` chars, `timeZone` from 597-entry IANA allowlist (`<= 64` chars), `workingHours` ISO days `1..=7`, `00:00..24:00` with `start < end`.

## Not built yet

Agreed, and not in the product today. The spec tools do not count these rows. Before one is built, it moves to "Examples of done" with a new E id.

| ID | Kind | Example | Will be checked by |
|---|---|---|---|
| P1 | positive | The full contact profile panel is opened → the person's calendar availability is shown, as on the profile card | verify |
| P2 | positive | A requests B, B blocks A, A retries while blocked, and B unblocks A → A's next request reaches B as an incoming pending request, without A cancelling the earlier request first | test |
| P3 | positive | The Connected contacts list is opened → external contacts whose account or membership is deactivated are not shown | test |
| P4 | negative | External DM creation overlaps removal or block → if removal or block commits first, creation fails with `403` and no DM is created | test |
| P5 | positive | The people list is scrolled → only the rows on screen are drawn | verify |
| P6 | positive | The Contacts sidebar is shown → department totals including subdepartments come from the server | test |
| P7 | positive | A name is searched in People → the server is asked and the first results appear without the whole directory being loaded | test |
| P8 | negative | Repeated `POST /v1/contacts/external` beyond the agreed rate → refused with `429` and `Retry-After` | test |
| P9 | negative | Sending `ext_dm` messages overlaps removal or block → if removal or block commits first, the send fails with `403` and no message is saved | test |

## Open questions

None.

## Slices

Filled in by the `slice` skill. A slice is one path a user can walk from start to finish.

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
