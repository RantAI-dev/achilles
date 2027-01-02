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
- Guests see only themselves (with stripped org fields) under Collaborators, get `404` on other users, and get `403` on Departments, Teams, Groups, External contacts, and Availability (E8, E9).
- External contact requests return uniform `202` (`contact: null`) for unknown/ineligible/blocked/valid targets, cap outgoing pending at `100`, serialize mutual requests and cancel-vs-accept races without deadlock, and preserve read-only `ext_dm` history on removal/block (E2, E3, E6, E7, E10, E12, E13).
- Validation enforces pagination clamping (`<= 200`), bad filter/cursor `400`, malformed/self email `400`, and deactivation cleanup across directory and external lists (E5, E11, E16).
- Multi-org recipients, block->retry->unblock recovery, and `ext_dm` write-tx race protection work without dead shadow rows or post-block messages (E14, E15, E17, E18).

## Must be fast

- Opening `/contacts`, switching tabs, and opening a member profile complete within 1 s locally; department counts and list rendering must not degrade quadratically at 100k users (E18).

## States to capture

- Desktop Everyone list (multi-timezone local time + off-hours moon), Org Chart view, Teams & Groups views, `ContactProfilePanel` open beside list & on self, Tablet overlay panel, Phone full-screen profile page & Add Contact drawer, External Contacts all 4 buckets (`Wants to connect`, `Connected`, `Invited`, `Blocked`), and Guest Collaborators-only view.

## Traps

- Groups sidebar shows server `group.memberCount` (includes invited) while clicking the group lists only active members (`GET /v1/user-groups/{id}/members`).
- Known bugs from code audit: multi-org external contact lookup picks oldest membership before filtering `guest`/same-org (`external/queries.rs:206-227`); block->retry->unblock leaves a permanent dead shadow row; deactivated external peers stay listed as `Connected`; `ContactProfilePanel` omits live calendar availability and freezes its clock on mount; `useDepartmentPeopleCounts` runs O(N_users × N_departments) on the main thread; no rate limit exists on send-then-delete external contact spam.
