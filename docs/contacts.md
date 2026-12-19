# Contacts (web)

How the Contacts module in `apps/web/src/modules/contacts` is laid out. The data comes from
`/v1/contacts/directory`, `/v1/departments`, `/v1/user-groups` and `/v1/contacts/external`.

## One list, many ways to narrow it

The sidebar is one menu: **Everyone**, **External** and **AI agents** first, then **Departments**
(sub-departments indented under their parent), **Teams** and **Groups**. Picking any of them shows
the same list on the right, with the same row: avatar, name and title, department, presence.

- A department lists its own people and everyone in the departments below it. The counts in the
  sidebar, on the org chart and in the list are the same number: directory people only, not the
  server's `memberCount`, which also counts invited members.
- When the departments form one tree under a single root, the root is the organization itself.
  Everyone already lists it, so the sidebar starts at its children.
- The shell's `contactsTab` says which kind of list is open (`org` for people, `teams`, `groups`,
  `external`, `agents`). `contactsStore` says which department, team or group, whose profile is
  open, and whether the org chart is showing.
- A tab the caller cannot use falls back to Everyone (`effectiveContactsTab`). Guests see
  **Collaborators**: only the people they share a channel, project or Space with.

## Rows and the profile

- A whole row opens the person's profile beside the list. On hover or keyboard focus, presence makes
  way for Message, Call and Email. Nothing that reaches out to a person is offered on your own row.
- From 1024 px the profile pushes the list; below that it slides over the list from the right, with the list staying behind. Focus moves into the profile when it opens and back to the row on close (Esc or the close button), and stays in the panel when you follow a manager or a report. It shows the four ways to reach the person
  (all four look the same; none is the primary), their local time against their working day, their
  email and department, who they report to, who reports to them, and their teams. The manager and
  the reports open their own profile; a team opens that team's list. Esc closes it.
- Each action follows the app's feature gates (`chat`, `mail`, `calendar`, calls) through
  `usePersonActions`.

## Org chart, external contacts and agents

- The chart button in the header (shown when departments exist) swaps the list for the department tree. Choosing a department
  closes the chart and lists that department.
- External contacts are grouped by where the connection stands: **Wants to connect** (accept or
  decline in the row), **Connected**, **Invited** and **Blocked**. The rest of the actions sit in
  the row's ⋯ menu, which stays put at the end of the row. **Add contact** in the header sends a
  request to one email.
- AI agents use the same rows: click to open one, the gear at the end of the row to configure it.
  A people search also lists the agents that match, under the people.

## On a phone

- There is no list pill and no header row. Lists are switched in the ☰ side drawer, which shows the Contacts
  menu (picking one closes the drawer). The title bar names the current list: "Contacts" for Everyone
  (and for guests), otherwise External, AI agents, a department, team or group, or Org chart.
- The page's extra actions are round buttons in the title bar, left of Search: the Org chart toggle
  (on Everyone and on a department's list, when departments exist) and a team's ⋯ menu. They hide
  while the search is open.
- The title bar shows no member count, unlike the desktop header: the bar keeps to the list's name, as
  Mail keeps to its folder's.
- Search is the round Search button at the top right ("Search contacts"), as in Mail and Chat. It puts a
  search field with Cancel under the title bar; Back closes it.
- The page's primary action is a floating button at the bottom right, like Mail's Compose: **Add
  contact** on External, **New group chat** on every list of people, none on AI agents. Add contact
  opens its form as a bottom sheet, and Back closes it. The list scrolls clear of the button.
- Rows show no hover actions and no presence column: anything but Available joins the title line.
  Message, Call and Email are on the profile.
- The profile covers the list as its own page, with a round back button at the top left. Browser Back
  closes it, so it never leaves Contacts. The list behind is `inert` (below 1024 px, where the profile overlays it, too), and the shell's title bar and tab bar step aside, as for a task, so Tab never reaches them. Focus moves into the page when it
  opens and back to the row on close. Choosing a team on the profile leaves the profile and shows that
  team's list. The copy-email button is always visible, since there is no hover.
- The ⋯ menu on external rows and the Configure gear on agents are always visible below 768 px.
