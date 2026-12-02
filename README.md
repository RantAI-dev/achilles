# Achilles

One workspace for team messaging, documents, structured data, tasks, and an AI assistant.

Achilles brings chat, mail, calendar, meetings, documents, spreadsheets, presentations, forms, relational databases, tasks, and approvals into a single web application. An AI assistant works across every module while enforcing per-user access permissions, and waits for human confirmation before taking any write action.

**Live Demo:** https://achilles-dummy.vercel.app/

## What you can do with it

- **Work from an Agentic-First Home & Unified Navigation:** Switch seamlessly between a calm 2-state Home (greeting, Do Not Disturb, inline AI Copilot with saved session history, unified Inbox, Today schedule & tasks, and recent files) and a full-height inline Copilot conversation view—backed by global TopBar Back/Forward history (`Alt+←` / `Alt+→`), clickable breadcrumbs, and `⌘K` Command Palette.
- **Focus work with Opt-In Project Scope:** Use the TopBar Project Switcher (`All Projects` vs. any active project) to filter Home, Workspace, Tasks, Copilot (`⌘J`), and `⌘K` Command Palette without forcing every Space file into a project. Projects support `company`, `team`, or `private` visibility, optional `defaultSpaceId`, project-level Copilot `instructions` / context, and many-to-many Workspace asset linking (`projectIds`) alongside general unlinked Space files.
- **Communicate in Chat and Mail:** Run Lark-style group chats and direct messages with per-user unread tracking (`unreadByUser`), threads, pinned workspace tabs, link cards, `External Guest` isolation badges, message-to-task conversion, and integrated Mail.
- **Collaborate in Workspace:** Keep Drive and Spaces (`Company`, `Team`, `Private`) in one hub alongside **Docs**, **Sheets**, **Slides**, **Forms**, and **Base** (multi-table relational tables with templates, Grid, Kanban, Dashboard, Schema ER, App Studio, and automations) with live card thumbnail previews.
- **Track execution in Tasks and Approvals:** Manage personal work across modules in **My Tasks**, triage incoming issue reports (`Triage` & `Reported by Me`), organize agile **Projects** (Sprint Board, Backlog, List, Epic Timeline), and route approval requests through the org chart.
- **Coordinate in Calendar and Meetings:** Manage personal, team (with teammate Free/Busy masking that hides private event details), and room calendars across dual timezones, run meetings, and turn AI meeting minutes into tasks.
- **Ask the assistant & build Custom Agents (`⌘J`):** Open Achilles Copilot as an inline Home experience (with `@agent` selection), floating dock, or right side panel; switch across saved conversation history scoped per user and project; and build, configure, or audit permission-scoped **AI Agents** in the first-class **Agents** module (`Personal`, `Team`, `Organization`, `Project`), Chat (`@mention` & Agent DMs with intersection RBAC), and Contacts (`AI Agents` directory tab).
- **Enforce Enterprise Multi-Persona RBAC & Privacy:** Preview 5 personas live (`Org Admin`, `Team Lead · Eng`, `Team Lead · Finance`, `Member · Eng`, `External Guest`) with strict personal `My Drive` and `Personal` Agent privacy (no Org Admin bypass), workspace sub-view read-only & cross-asset enforcement across Docs/Sheets/Slides/Forms/Base, fail-closed per-user notifications and Copilot sessions, External Guest isolation across modules, DLP and dynamic watermarking, SSO/Passkey policies, AI exclusion rules, and audit logs.

Product scope and system architecture: [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Both documents are also viewable inside the web app.

## Architecture highlights

- **Swappable data source:** All workspace data enters the app through the `WorkspaceDataSource` adapter (`apps/web/src/data/dataSource.ts`). The default `seedWorkspaceDataSource` loads demo data for the `RantAI` tenant. To connect a real REST, GraphQL, or database backend, add an adapter that returns a `WorkspaceSnapshot`. UI components do not change.
- **Unified `+` flows:** Each module exposes a `+ New ...` action in its header, and the AppRail `+` and `⌘K` Quick Actions open the same flows globally. Calendar `+ New Event` can book an Achilles Video Room. Meetings `+ New Meeting` runs `upcoming` → `live` → `recorded` and syncs with the calendar. Approvals notify the requester and post the decision to the linked Chat channel.
- **Event-driven Base Automations:** Automation rules run on store events (`addBaseRecord` and `updateBaseRecordStage`), not on a polling loop.
- **Zero-leak RBAC:** Permission checks (`canViewApproval`, `canViewAgent`, and others in `apps/web/src/lib/permissions.ts`) gate module content. Restricted items show a placeholder instead of their content.
- **Real-date Calendar:** The `Day`, `Week`, `Month`, and `Rooms` views run on real ISO dates (`YYYY-MM-DD`). The sidebar has a clean mini-calendar and non-working day toggle, while clicking the `GMT+7` time-axis header lets users switch primary timezone (default `WIB (GMT+7)`) or enable an optional secondary timezone column (`WITA`, `WIT`, `SGT`, `UTC`, or `PST`). Copilot Smart Schedule picks working days that are not holidays.
- **Per-organization working schedule:** Owners and admins set working days, working hours, the first day of the week, and public or company holidays under **Admin → Teams & Spaces**. The calendar, date pickers, and smart scheduling read these settings. Date math and conflict checks live in `apps/web/src/lib/schedule.ts`.
- **Meeting room booking:** The `Rooms` timeline filters by capacity and equipment. The equipment list comes from each organization's room data, not from a hardcoded list. It shows live in-use status and blocks double-booking in both the booking form and the store. External `guest` accounts cannot see or book internal rooms.
- **Shared date picker:** Calendar, Meetings, Tasks, Base, and Admin use one `DatePicker`, built from a shadcn `Calendar` (on `react-day-picker`) and a Base UI `Popover`. The app has no native `<select>` or `<input type="date">` elements.

## Repository layout

```text
achilles/
├── apps/
│   └── web/                # Vite, React, and TypeScript web application
└── docs/
    ├── REQUIREMENTS.md     # Product requirements (v1.5)
    └── ARCHITECTURE.md     # System architecture and planned Rust backend workspace
```

## Run locally

Requires [Bun](https://bun.sh/) `1.3+` (or Node.js `20+`).

```bash
cd apps/web
bun install
bun run dev
```

To verify a production build locally:

```bash
cd apps/web
bun run build
bun run preview
```

## Deploy

SPA routing is pre-configured for **Vercel** (`apps/web/vercel.json`) and **Cloudflare Pages** (`apps/web/public/_redirects`).

| Setting | Value |
| :--- | :--- |
| Root Directory | `apps/web` |
| Framework Preset | `Vite` |
| Install Command | `bun install` |
| Build Command | `bun run build` |
| Output Directory | `dist` |
