# Achilles

**One workspace for team messaging, documents, structured data, tasks, and permission-aware AI.**

Chat, mail, calendar, meetings, docs, sheets, slides, forms, relational databases, tasks, approvals, and custom AI agents in a single web application.

**Live:** [achilles-dummy.vercel.app](https://achilles-dummy.vercel.app) · **Specs:** [Requirements](docs/REQUIREMENTS.md) · [Architecture](docs/ARCHITECTURE.md)

> [!NOTE]
> Interactive frontend prototype backed by an in-memory `WorkspaceDataSource` (`RantAI` demo tenant). No backend is required to run locally; the planned Rust modular monolith backend is specified in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Modules

| | |
| --- | --- |
| **Home** | Two-state hub with greeting, Do Not Disturb, unified Inbox, Today schedule and tasks, recent files, and an inline AI Copilot with per-user saved session history that expands to a full-height view. |
| **Agents & Copilot (`⌘J`)** | Permission-scoped AI assistant available inline, as a floating dock, or as a right side panel. Build and audit custom agents (`Personal`, `Team`, `Organization`, `Project`), `@mention` them in Chat, or message them directly. |
| **Chat** | Group channels and direct messages with per-user unread tracking (`unreadByUser`), threads, pinned workspace tabs, link cards, `External Guest` isolation badges, `@agent` mentions, and message-to-task conversion. |
| **Mail** | Integrated inbox (`Inbox`, `Starred`, `Sent`, `Drafts`, `Archive`) with threaded replies and cross-module references. |
| **Calendar** | Real ISO date (`YYYY-MM-DD`) `Day`, `Week`, `Month`, and `Rooms` views with a sidebar mini-calendar, non-working day toggle, `WIB (GMT+7)` default with a clickable `GMT+7` time-axis popover for optional secondary timezone (`WITA`, `WIT`, `SGT`, `UTC`, `PST`), teammate Free/Busy masking, Copilot Smart Schedule, and Meeting Room Booking with anti double-booking. |
| **Meetings** | Video room lifecycle (`upcoming` → `live` → `recorded`) synced with Calendar room availability, turning AI meeting minutes into tracked tasks. |
| **Workspace** | Drive and Spaces (`Company`, `Team`, `Private`) unifying **Docs**, **Sheets**, **Slides**, **Forms**, and **Base** (multi-table relational databases with templates, Grid, Kanban, Dashboard, Schema ER, App Studio, and event-driven automations) with live card thumbnails. |
| **Tasks** | Cross-module **My Tasks** (`All`, `Today`, `Upcoming`, `Overdue`, `Completed`), incoming issue **Triage** and **Reported by Me**, plus agile **Projects** (`Sprint Board`, `Backlog`, `List`, `Epic Timeline`). |
| **Approvals** | Org-chart approval routing that notifies requesters and posts decisions back to linked Chat channels. |
| **Contacts** | Directory across `Org Chart`, `Teams`, `Groups`, `External`, and `AI Agents` tabs with working hours and timezone metadata. |
| **Admin** | Organization governance across `DLP`, `SSO / Passkey`, `AI Governance`, `Audit Logs`, and `Teams & Spaces` (including per-organization working days, working hours, week start day, and public or company holidays). |
| **Navigation & Scoping** | TopBar Back/Forward history (`Alt+←` / `Alt+→`), clickable breadcrumbs, `⌘K` Command Palette, unified `+` quick-create flows, and an opt-in Project Switcher (`All Projects` vs. active project) that scopes Home, Workspace, Tasks, Copilot, and `⌘K` without forcing every Space file into a project. |

Light and dark themes, keyboard navigation, and a built-in **Requirements & Architecture** viewer synced directly from [`docs/`](docs).

## Principles

- **Permission-checked everywhere.** Every module, search result, notification, and Copilot context passes through [`permissions.ts`](apps/web/src/lib/permissions.ts). Personal `My Drive` and `Personal` Agents stay private with no Org Admin bypass, and External Guests are isolated across modules.
- **Human-in-the-loop AI.** Copilot reads only what the active user can see, honors opt-in project instructions, and asks for confirmation before running write actions.
- **Real dates and org schedule rules.** Calendar views, date pickers, room availability, and Copilot Smart Schedule read each organization's working days, working hours, week start, and holidays from [`schedule.ts`](apps/web/src/lib/schedule.ts), blocking room double-booking in both the UI and store.
- **Swappable data boundary.** All workspace data enters through `WorkspaceDataSource` in [`dataSource.ts`](apps/web/src/data/dataSource.ts). Demo seed data lives strictly in [`seedData.ts`](apps/web/src/data/seedData.ts); UI components never hardcode tenant data.
- **Consistent UI primitives.** Built on shadcn/ui `Calendar` (`react-day-picker`), Base UI (`Dialog`, `Popover`, `Select`, `Switch`, `Menu`, `Tooltip`), `cmdk`, `Sonner`, `Vaul`, and `NumberFlow`, with zero native `<select>` or `<input type="date">` controls.

## Architecture

```text
WorkspaceDataSource (apps/web/src/data/dataSource.ts)
  ├── seedWorkspaceDataSource  ──► RantAI demo tenant (seedData.ts)
  └── future API adapter       ──► Rust modular monolith (docs/ARCHITECTURE.md)
                │
                ▼
AchillesContext (store) ◄── permissions.ts · schedule.ts · taskDates.ts
                │
                ├── 11 Workspace Modules (Home, Agents, Chat, Mail, Calendar,
                │   Meetings, Workspace, Tasks, Approvals, Contacts, Admin)
                ├── Overlays (Copilot ⌘J, CommandPalette ⌘K, Dialogs, Watermark)
                └── Docs Viewer ◄── bun run sync-docs ◄── docs/*.md
```

| Part | Role |
| --- | --- |
| [`apps/web/src/data`](apps/web/src/data) | `WorkspaceDataSource` contract (`WorkspaceSnapshot`) and isolated `RantAI` seed data. |
| [`apps/web/src/store`](apps/web/src/store) | `AchillesContext` state, cross-module flows, event-driven Base automations, and room conflict enforcement. |
| [`apps/web/src/lib`](apps/web/src/lib) | Pure RBAC/ReBAC guards (`permissions.ts`), ISO date & timezone schedule engine (`schedule.ts`), and task date buckets (`taskDates.ts`). |
| [`apps/web/src/modules`](apps/web/src/modules) | All 11 workspace modules plus the in-app Markdown & Mermaid `docs-viewer`. |
| [`apps/web/src/components`](apps/web/src/components) | Shell layout (`AppRail`, `ContextSidebar`, `TopBar`), global overlays, and shared UI primitives (`DatePicker`, `Calendar`, `Select`, `Dialog`, `SegmentedControl`). |
| [`docs`](docs) | Product requirements (`REQUIREMENTS.md`, v1.7) and system architecture (`ARCHITECTURE.md`, v1.7). |

**Stack:** Bun · Vite 6 · React 19 · TypeScript 7 · Tailwind CSS v4 · Base UI · react-day-picker · cmdk · Motion · Sonner · Vaul · NumberFlow · Mermaid

## Getting started

Requires [Bun](https://bun.sh/) `1.3+` (or Node.js `20+`).

```bash
cd apps/web
bun install
bun run dev      # syncs docs and starts http://localhost:5173
```

### Scripts

Run inside `apps/web`:

| Command | Description |
| --- | --- |
| `bun run dev` | Sync `docs/` into the in-app viewer and start the Vite dev server |
| `bun run build` | Sync `docs/`, run TypeScript 7 `tsc -b`, and build for production into `dist/` |
| `bun run preview` | Preview the production build locally |
| `bun run sync-docs` | Mirror `docs/REQUIREMENTS.md` and `docs/ARCHITECTURE.md` into `src/content/` |
| `bun run typecheck` | Run strict app TypeScript 7 typecheck (`tsconfig.app.json`, test files excluded) |
| `bun test` | Run unit tests under `src/lib/__tests__/` with `bun:test` |

The typecheck and the build run the native TypeScript 7 compiler from the `typescript7` package
(`node_modules/typescript7/bin/tsc`). The `typescript` 5 package stays only because
`openapi-typescript` imports the compiler's JavaScript API, which TypeScript 7.0 does not ship;
removing it breaks `scripts/gen-api.sh` and the `schema.gen.ts` check. `node_modules/.bin/tsc` and
the editor's built-in TypeScript are still version 5, so run the package scripts, not `tsc` directly.
TypeScript 7 also defaults `types` to `[]`: a global from an `@types` package that no file imports
fails the typecheck.

## Deployment

SPA routing rewrites are pre-configured in [`apps/web/vercel.json`](apps/web/vercel.json) and [`apps/web/public/_redirects`](apps/web/public/_redirects).

| Setting | Value |
| --- | --- |
| Host | Vercel or Cloudflare Pages |
| Root Directory | `apps/web` |
| Framework Preset | `Vite` |
| Install Command | `bun install` |
| Build Command | `bun run build` |
| Output Directory | `dist` |

## Security and RBAC

- **Live persona switching.** Click the profile avatar in the top-left AppRail to test RBAC live across all seeded roles (`Owner`, `Admin`, `Team Leads`, `Members`, and `External Guest`).
- **Fail-closed visibility.** Restricted approvals, agents, workspace assets, notifications, and Copilot sessions are hidden or masked (`Busy · Free/Busy only`) rather than leaked.
- **External Guest isolation.** Guest accounts cannot view or book internal meeting rooms, cannot access internal Admin governance, and see explicit isolation badges in shared channels.
- **Governance controls.** Admin includes DLP policies, dynamic watermark overlay, SSO/Passkey rules, AI exclusion folders, and an append-only audit log.
