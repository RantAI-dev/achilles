# Achilles

One workspace for team messaging, documents, structured data, tasks, and an AI assistant.

Achilles brings chat, mail, calendar, meetings, documents, spreadsheets, presentations, forms, relational databases, tasks, and approvals into a single web application. An AI assistant works across every module while respecting access permissions, and waits for a person to confirm before taking any write action.

## What you can do with it

- **Stay on top of work in Home:** Review mentions, notifications, inline approvals, recent files, and today's schedule in one inbox, with Do Not Disturb and a quick AI prompt bar.
- **Communicate in Chat and Mail:** Run group conversations and direct messages with threads, pinned workspace tabs, link cards, message-to-task conversion, and integrated mail.
- **Collaborate in Workspace:** Keep Drive and Wiki in one hub alongside **Docs**, **Sheets**, **Slides**, **Forms**, and **Base** (relational tables with templates, Grid, Kanban, Dashboard views, and automations).
- **Track execution in Tasks and Approvals:** Manage personal work across modules in **My Tasks**, organize team **Projects** in List or Board views, and route approval requests through the org chart.
- **Coordinate in Calendar and Meetings:** Manage personal, team, and room calendars across dual timezones, run meetings, and turn AI meeting minutes into tasks.
- **Ask the assistant:** Open Achilles Copilot (`⌘J`) as a floating dock or side panel, switch across saved conversation history, and follow clickable citations back to source items.
- **Govern access in Admin:** Manage org directory, groups, DLP and dynamic watermarking, SSO/Passkey policies, AI exclusion rules, and audit logs.

Product scope and system architecture: [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Both documents are also viewable inside the web app.

## Repository layout

```text
achilles/
├── apps/
│   └── web/                # Vite, React, and TypeScript web application
└── docs/
    ├── REQUIREMENTS.md     # Product requirements (v1.3)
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
