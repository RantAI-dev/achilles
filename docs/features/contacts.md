# Contacts directory and external connections

Users browse the organization directory, org chart, teams, and user groups, view member profiles and live availability, and send, accept, decline, remove, or block cross-organization external contacts.

- Where: Left rail > Contacts (`/contacts`) > Everyone, External, Departments (and Org chart toggle), Teams, or Groups; clicking a person opens `ContactProfilePanel`; avatars elsewhere open floating `ProfileCard`
- Shortcut: `/` focuses search; `Esc` clears search or closes `ContactProfilePanel` restoring focus; `⌘K` / `Ctrl+K` searches contacts to open a DM
- Spec: docs/specs/contacts.md
- Flow: none yet

## Before you start

- Server running in `api` mode (`VITE_API_MODE=api`) with `contacts`, `contacts.departments`, and `contacts.groups` capabilities enabled and seeded users across departments, teams, groups, a guest, and a second org for external contacts.

## Must be true

- Internal members browse Everyone, Departments/Org chart, Teams, and User Groups, view profiles/working hours, and see real availability only for self and teammates (`unknown` otherwise) (E1, E4).
- Guests get only themselves from the directory API (empty `teamIds`, null profile values), `404` on other users, and `403` on Departments, Teams, Groups, External contacts, and Availability (E8, E9, E30, E31, E32); on screen, Collaborators lists non-guest coworkers from shared chat conversations, visible spaces, and visible non-archived projects in their available people list and hides guests (E19).
- External contact requests return the same-shaped `202` (`contact: null`) below the cap for unknown, ineligible, blocked-by-target, and valid targets; an existing accepted/blocked connection returns `409`; outgoing pending caps at `100` per organization; mutual requests and cancel-vs-accept races settle without deadlock; after removal/block new `ext_dm` writes return `403` while history, read markers, and buzz acknowledgements still work (E2, E3, E6, E7, E10, E12, E13, E21, E22, E23, E24, E25, E33, E34, E35).
- Validation enforces pagination clamping (`<= 200`), nonpositive-limit/malformed-cursor `400`, bad filter `400`, malformed/self email `400`, malformed contact ID `400`, and oversize `413`; deactivating a department head removes them from directory and group lists and nulls `headId` (E5, E11, E16, E26, E27, E28, E29).
- A person active in any membership of the sender's organization returns `409` first; otherwise requests land in the recipient's oldest active organization (by creation time, then organization), and a guest oldest membership creates no incoming request anywhere (E12, E15, E20).

## Must be fast

- No limit set.

## States to capture

- Desktop Everyone list (multi-timezone local time + off-hours moon), Org Chart view, Teams & Groups views, `ContactProfilePanel` open beside list & on self, Tablet overlay panel, Phone full-screen profile page & Add Contact drawer, External Contacts all 4 buckets (`Wants to connect`, `Connected`, `Invited`, `Blocked`), and Guest view (Collaborators).

## Traps

- Groups sidebar shows server `group.memberCount` (includes invited) while clicking the group lists only active members (`GET /v1/user-groups/{id}/members`).
