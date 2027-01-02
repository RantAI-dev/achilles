# System Architecture & Monorepo Blueprint — Achilles

| Metadata | Detail |
| :--- | :--- |
| **Product** | **Achilles** (All-in-One AI-Native Workspace Suite) |
| **Document Status** | Draft v1.8 (Aligned with `REQUIREMENTS.md` v1.8, W4/W5 ditukar — Chat Engine, Decoupled Email Track & 8-Wave + 2-Track Roadmap) |
| **Architecture Style** | **Rust Modular Monolith** (Single-Binary Ready → Microservice Splittable) + **Modular React SPA** |
| **Core Tech Stack** | **Frontend:** Vite, React, TypeScript, WASM (`IronCalc`) · **Backend:** Rust (`Axum`, `Tokio`, `SQLx`, `yrs`, `Tantivy`, `Rig`) · **Data:** PostgreSQL (`pgvector`), S3-Compatible Storage |
| **Deployment Target** | *Cloud-First, Self-Host Ready* (1-Node Minimal hingga Multi-Node Enterprise Cluster) |

---

## 1. Architectural Principles

1. **Enteng by Default (*Low Footprint*):** Tidak ada runtime JVM, Python server terpisah, Elasticsearch, atau LibreOffice sidecar di *core path*. Satu server internal/UMKM cukup menjalankan **1 binary Rust + PostgreSQL + Object Storage** (opsional + Media SFU untuk Meetings).
2. **Modular Monolith dengan Batas Domain Tegas:** Setiap modul bisnis (Message, Calendar, Meetings, Workspace, Base, Tasks, Approvals, AI) adalah *Rust crate* terpisah di dalam Cargo Workspace. Komunikasi antar-modul wajib melewati *trait / domain service* atau *internal event bus*, **tidak boleh query lintas tabel modul secara langsung** — sehingga modul berat (misal `achilles-ai` atau `achilles-crdt`) dapat dipecah menjadi proses/deployment terpisah kapan saja tanpa refactor besar.
3. **Single Source of Truth untuk Identitas & Hak Akses:** Seluruh modul (termasuk Search dan AI Copilot RAG) memakai **Centralized Permission Engine (ReBAC)** dan **Contacts/Org Chart** yang sama.
4. **Clean-Room & Permissive Only:** Hanya menggunakan crate Rust & library Frontend berlisensi permisif (**MIT / Apache-2.0 / BSD-3**); arsitektur meniru pola terbaik (ATM) namun implementasi bersih di Rust + React.
5. **Cloud-First, Self-Host Ready:** Seluruh infrastruktur eksternal (Storage, PubSub/Queue, Mail Transport, LLM Provider, Media Plane, Auth IdP) dibungkus di belakang *Rust Trait* agar mudah diganti antara mode single-node, SaaS cloud, dan On-Premise Enterprise.

---

## 2. High-Level System Topology

```mermaid
flowchart TB
    subgraph Client["Web Client (Vite + React + TypeScript)"]
        Shell["App Shell (Nav, Cmd+K, AI Drawer, Auth)"]
        ModMsg["Message UI"]
        ModCal["Calendar & Meetings UI"]
        ModDocs["Docs (Tiptap + Yjs)"]
        ModSheets["Sheets (Canvas + IronCalc WASM)"]
        ModSlides["Slides (Canvas Engine)"]
        ModBase["Base, Forms, Tasks & Approvals UI"]
    end

    subgraph Edge["Gateway / Reverse Proxy (TLS 1.3)"]
        Proxy["Nginx / Caddy / Cloudflare"]
    end

    subgraph RustCore["Achilles Rust Core (Modular Monolith Binary)"]
        API["HTTP REST / SSE API (Axum)"]
        WS["Unified WebSocket Gateway (Chat, Presence, Notifications, CRDT)"]
        AuthPerm["Identity (Opaque Session / Invite-Only -> SSO) + ReBAC Permission Engine"]
        Domain["Domain Crates: Contacts · Message · Calendar · Drive/Docs · Base/Flow · Tasks"]
        CRDT["CRDT Sync Engine (yrs)"]
        Search["Search Engine Trait (PG FTS -> Tantivy)"]
        AI["AI Copilot Orchestrator & RAG (Rig)"]
        Jobs["Background Workers & Flow Runner"]
        EventBus["RealtimeBus (Broadcast / NATS) + Durable Outbox (PG)"]
    end

    subgraph Data["Data & Infra Layer"]
        PG[("PostgreSQL 16+ (Core Data + Outbox + Base + pgvector)")]
        S3[("Object Storage (Local FS / SeaweedFS / S3 / R2)")]
        Broker[("NATS Apache-2.0 / Valkey BSD-3 (Optional: Multi-Node Cluster)")]
        Media["Meetings Media Plane (W3: LiveKit Apache-2.0 / str0m)"]
        Mail["Email Transport (Track E: LogOnly -> AWS SES / BYOC / Stalwart)"]
        LLM["LLM & STT Providers (Cloud API / BYOK / Private Ollama-vLLM)"]
    end

    Client <-->|"HTTPS / WSS"| Proxy
    Client <-->|"WebRTC Media"| Media
    Proxy <--> API
    Proxy <--> WS

    API --> AuthPerm
    WS --> AuthPerm
    AuthPerm --> Domain
    WS <--> CRDT
    Domain <--> EventBus
    EventBus --> Search
    EventBus --> Jobs
    EventBus --> AI

    Domain <--> PG
    CRDT <--> PG
    CRDT -.->|"tiering async snapshot dingin/besar (nanti)"| S3
    Domain <--> S3
    Search -.->|"Mode B / indeks file unggahan"| S3
    AI <--> PG
    AI <--> Search
    AI <--> LLM
    Domain <-->|"Control/Token/Webhook"| Media
    Domain -.->|"Track E: MailTransport"| Mail
    EventBus -.->|"Multi-node mode"| Broker
```

---

## 3. Monorepo Structure (Vite + React + Rust Workspace)

Menggunakan satu repository (*polyglot monorepo*) agar perubahan tipe data API antara Rust dan TypeScript selalu sinkron (via `ts-rs` atau `utoipa` → OpenAPI TypeScript codegen).

```text
achilles/
├── Cargo.toml                      # Rust Workspace root
├── package.json                    # pnpm workspace root (Frontend & shared TS packages)
├── docs/                           # PRD, Architecture, Schema, ADRs
│
├── apps/
│   └── web/                        # Vite + React + TypeScript SPA
│       └── src/
│           ├── app/                # App Shell, Router, Global Providers, Cmd+K, AI Drawer
│           ├── shared/             # Design System UI, API Client, WS Client, Auth, i18n
│           └── modules/            # Strict lazy-loaded route chunks (code-split)
│               ├── message/
│               ├── contacts/
│               ├── calendar/
│               ├── meetings/
│               ├── workspace/      # Drive & Wiki Hub
│               ├── docs/           # Tiptap Core + Yjs + Custom Embeds
│               ├── sheets/         # Canvas Grid + IronCalc WASM Web Worker
│               ├── slides/         # React Canvas Slides Editor
│               ├── forms/          # Form Builder & Public Form Renderer
│               ├── base/           # Multi-Table Grid, Kanban, Dashboard, Schema ER, App Studio
│               ├── tasks/          # My Tasks & Jira-Level Agile Projects (Board, Backlog, Timeline)
│               ├── approvals/      # Approval Inbox & Workflow Builder
│               ├── agents/         # First-Class AI Agents Directory, Playground & Studio Builder
│               └── admin/          # Enterprise Admin Console & AI Governance
│
├── packages/
│   ├── api-types/                  # Auto-generated TypeScript types from Rust (ts-rs / OpenAPI)
│   ├── base-sdk/                   # Typed CRUD hooks (@achilles/base-sdk) for Base App Studio
│   └── ironcalc-wasm/              # Compiled Rust IronCalc -> WASM package for Sheets
│
├── crates/
│   ├── achilles-server/            # Main executable binary (wires Axum router, WS, workers) [W1]
│   ├── achilles-core/              # Config, Errors, Tenant Context, Traits (Storage, Bus, MailTransport, PolicyGate, Media, LLM) [W1]
│   ├── achilles-db/                # PostgreSQL pool, migrations, outbox_events, idempotency_keys, RLS helpers; outbox routing & scheduled_jobs (W3) [W1 -> W4]
│   ├── achilles-auth/              # Argon2id, Opaque Session, Invite-Only Guard, user_emails; SAML/OIDC SSO & SCIM [W1 -> W8]
│   ├── achilles-perm/              # Centralized ReBAC/RBAC Engine (check/list_objects trait + tuple schema W1; hierarchical W4) [W1]
│   ├── achilles-contacts/          # Org Chart, Teams (auto_space), manager_id, External Contacts [W1]
│   ├── achilles-realtime/          # Axum WebSocket Gateway, One-Time Ticket, Screen-Scoped Presence, RealtimeBus [W1]
│   ├── achilles-message/           # channel/dm/ext_dm, seq/resync; W2 polish: threads, reactions, CardHandler; W3 call lifecycle hooks [W1 -> W3]
│   ├── achilles-blobs/             # Shared S3 Presigned Object Storage (Chat attachments W1; Email .eml Track E) [W1]
│   ├── achilles-audit/             # Immutable Append-Only Audit Log emission (W1); retention & SIEM exporter (W8) [W1 -> W8]
│   ├── achilles-notify/            # Notification Center + NotificationSource registry [W2]
│   ├── achilles-calendar/          # Personal/Team/Room Calendars, RRULE, Free/Busy, generic conference field [W3]
│   ├── achilles-tasks/             # My Tasks (TaskSource registry), Triage, Agile Projects & Sprints, asset_project_links [W5]
│   ├── achilles-home/              # Home Overview read composition [W5]
│   ├── achilles-search/            # SearchBackend trait (PG FTS W5 -> Tantivy + pgvector W7), ACL-aware via perm [W5 -> W7]
│   ├── achilles-workspace/         # Drive, Flat Spaces, My Drive privacy, Sharing, Guest Links [W4]
│   ├── achilles-crdt/              # Y-Rust (yrs) real-time collaboration & snapshot compaction [W4]
│   ├── achilles-collab/            # Per-document WebSocket rooms, limits (max_rooms, max_rooms_per_org), revocation & checkpointing [W4]
│   ├── achilles-docs/              # Docs helpers, relative-position comments & mentions [W4]
│   ├── achilles-doc-codec/         # Pure Rust doc schema, validation, Markdown codec; also built to WASM from wasm/ [W4]
│   ├── achilles-base/              # Unified Engine for Multi-Table Relational Base, Forms, Schema, Rollups & aggregate API [W6]
│   ├── achilles-flow/              # Unified Workflow Engine: Automation Runner + Approvals State Machine [W6]
│   ├── achilles-ai/                # Rig LLM Orchestrator, Permission-Aware RAG, Agents, AI Fields, AI Minutes [W7]
│   ├── achilles-base-apps/         # Built-in App Studio Runtime, Prompt/Manual Schema & Published App Routing [W7]
│   ├── achilles-policy/            # Enterprise DLP PolicyGate implementation & Dynamic Watermark [W8]
│   ├── achilles-mail/              # [Track E — Decoupled] MailTransport AWS SES (Jakarta/SG), mail-parser, BYOC/Stalwart
│   ├── achilles-meetings/          # Room Signaling, MediaPlane (LiveKit/str0m), Calls, Recording -> blobs [W3]
│   └── achilles-office/            # [W4] IronCalc Sheets backend, Slides, .docx/.xlsx/.pptx I/O (living embeds: Track O)
│
└── infra/
    ├── docker/                     # Minimal single-node Compose & Multi-node production Compose
    └── helm/                       # Kubernetes Helm Chart (Enterprise / Self-Hosted)
```

---

## 4. Deep-Dive: Core Subsystems & Engines

### 4.1 Multi-Tenant Isolation, Wave 1 Auth, External Contacts & 3-Pillar Model (`achilles-auth`, `achilles-contacts`, `achilles-core`)
- **Wave 1 Identity & Auth (Email sebagai Login Dulu, Verifikasi Ditunda Aman):**
  - **Entitas Terpisah:** `users` (identitas global lintas org), `user_emails` (email login terpisah dengan **`UNIQUE (email_normalized)` penuh** — `trim + lowercase + NFKC`), `sessions` (token opaque ter-hash di DB, dikirim lewat cookie `HttpOnly; Secure; SameSite=Lax` agar logout/revoke instan; **bukan** JWT untuk web session; siap diperluas ke `session_org_grants` saat SSO/timeout org aktif di W8), dan `org_members`. Password di-hash menggunakan **`argon2id`** dengan rate limit per IP dan per email sejak W1.
  - **Config Guard Anti Pre-Hijacking:** Dua konfigurasi eksplisit: `auth.signup_mode = invite_only | open` dan `auth.email_verification = off | required`. **Server wajib menolak boot** apabila `signup_mode = open` sementara `email_verification = off`. Dengan demikian Wave 1 berjalan aman di mode **`invite_only`** (admin menerbitkan tautan invite & reset password lewat UI admin / `MailTransport::LogOnly`), tanpa risiko pengambilalihan email orang lain dan **nol migrasi skema** saat verifikasi dinyalakan di Track E Tahap A.
- **Explicit Tenant Boundary:** Setiap request terautentikasi menghasilkan `RequestContext { user_id, org_id, org_role, team_ids[], is_guest, session_id }`.
- **Model Kontak Eksternal ala Lark vs Role `guest`:**
  - **External Contacts (`contact_connections`: `pending | accepted | blocked`):** Pengguna eksternal mendaftar akun Achilles sendiri menggunakan email mereka, saling menambahkan kontak, lalu langsung ber-DM 1:1 lintas organisasi (`ext_dm`) di inbox masing-masing **tanpa perlu pindah org** dan tanpa menjadi guest di org lawan bicara.
  - **Guest Access Model (`org_role = 'guest'`):** Khusus kontraktor/mitra yang diundang eksplisit masuk ke channel, Space, atau Project internal perusahaan. Beroperasi dengan isolasi *Zero-Leak* (dibatasi `getCollaboratorIdsForGuest` dan kontrak izin per modul; wajib lolos *guest release gate* di setiap wave).
- **3-Pillar Domain Model (Max 3 Flat Layers) + Opt-In Project Scope:**
  1. **Organization (`org_id`):** Batas isolasi tenant tingkat atas dengan kolom `org_id UUID NOT NULL`, **PostgreSQL Row-Level Security (RLS)** (`app.current_org_id`) sebagai *safety net* lapis kedua, serta kebijakan tingkat organisasi seperti **`SpaceCreationPolicy`** (`admins_only | admins_and_leads | all_members`).
  2. **Teams (`teams`):** Grup manusia & RBAC (`@handle`, `lead_id`, `member_ids[]`, `auto_space`, `default_space_id?`) untuk routing Approvals, ownership Space, dan optional `owner_team_id` pada Projects. **Non-Admin Team Lead Self-Service:** Team Lead (`org_role = 'member'`) dapat mengelola anggota Tim mereka (`Contacts → Teams`) dan Space milik Tim mereka tanpa memperoleh akses ke **Enterprise Admin Console**, sementara perubahan `@handle`, penggantian `lead_id`, atau pembuatan/penghapusan Tim tetap dikunci khusus **Org Admin (`owner | admin`)**.
  3. **Workspace Spaces (`workspace_spaces`):** Kontainer konten datar (`visibility: 'company' | 'team' | 'private'`, `default_access: 'view' | 'edit'`, `team_id?`, `manager_ids[]`, `member_ids[]`) yang mengelompokkan aset (`workspace_assets.space_id`) tanpa *nested sub-spaces* berlebih. **Private Spaces** membatasi visibilitas hanya pada `manager_ids[]` dan `member_ids[]` (strict ABAC/membership isolation). Aset di dalam Space bersifat umum/unlinked secara bawaan dan dapat ditautkan secara opsional ke proyek.
  4. **Opt-In Project Scope (`task_projects` / `Project` & `asset_project_links`):**
     - `TaskProject` / `Project` menyimpan `visibility: 'company' | 'team' | 'private'`, optional `owner_team_id?`, optional `default_space_id?` (kolom UUID opaque nullable, divalidasi via trait `SpaceDirectory` milik Workspace yang sudah ada sejak W4), `description` / `instructions?` (konteks Copilot level proyek), serta `status: 'active' | 'archived'`.
     - **Many-to-Many Asset Linking (`asset_project_links` di `achilles-tasks`):** Satu aset Workspace dapat ditautkan ke nol, satu, atau banyak Project melalui dialog **`Link to Project...`** sehingga `achilles-tasks` (W5) bergantung satu arah ke `achilles-workspace` (W4) tanpa *forward dependency*.
     - **Global `activeProjectScope` & RBAC-Safe Navigation Snapshots:** `TopBar` mengatur `activeProjectScope` (`null` = *All Projects* vs `projectId`) yang memfilter **Home**, **Workspace**, **Tasks**, **Copilot (`⌘J`)**, dan **Global Search (`⌘K`)** secara sinkron. Baik `restoreSnapshot` (Back/Forward History `Alt+←`/`Alt+→`) maupun `switchCurrentUser` melakukan sanitasi otomatis terhadap state navigasi aktif agar perubahan persona atau traversal history tidak pernah menyisakan state tanpa izin.

---

### 4.2 Centralized Hybrid RBAC + ABAC / ReBAC Permission Engine (`achilles-perm` & `src/lib/permissions.ts`)
Ini adalah tulang punggung keamanan **Achilles** (meniru pola Google Zanzibar / OpenFGA dalam Rust + PostgreSQL, dan dicerminkan 1:1 oleh fungsi pure TypeScript `apps/web/src/lib/permissions.ts` untuk validasi client/prototype).

- **Kontrak Anti-Rework Lintas Wave (`achilles-perm`):**
  - **Interface & Skema Final di W1:** Trait `PermissionService` (`check(subject, relation, object)` dan `list_objects(subject, relation, object_type)`), daftar subject types **`user | guest | bot | agent`**, serta tabel tuple (sudah mendukung `subject_set` / userset) dikunci sejak **W1**.
  - **Evaluator Bertahap Tanpa Ubah Caller:** Di W1–W3, internal `achilles-perm` menjalankan **evaluator flat/1-hop** (ringan untuk org, team, conversation, contact, calendar, meetings, calls). Di W4, evaluator internal diperluas ke **recursive/hierarchical traversal** (`team → space → asset`) **tanpa mengubah 1 baris pun signature trait atau kode caller** — dikunci oleh *contract test* yang sama, dan seluruh caller dilarang bypass via SQL JOIN langsung ke tabel membership.
  - **PolicyGate Hook sejak W1:** Trait `PolicyGate` (*pre-write* & *pre-share*) dipasang sejak W1 sebagai *no-op*, lalu diisi oleh `achilles-policy` (DLP & Dynamic Watermark) di W8 sehingga seluruh modul otomatis terlindungi tanpa refactor.
- **Kontrak Fungsi Otorisasi Terpusat (`permissions.ts` → Rust `achilles-perm`):**
  1. **Spaces & Content:**
     - `canCreateSpace(user, teams, policy)` → mengikuti `SpaceCreationPolicy` (`admins_only | admins_and_leads | all_members`; ditolak untuk `guest`).
     - `canViewSpace(user, space, teams)` → `company` (semua non-guest), `team` (Org Admin, `managerIds`, atau anggota `teamId`), `private` (hanya `managerIds ∪ memberIds`).
     - `canManageSpace(user, space, teams)` → `managerIds`, Org Admin (untuk non-private; untuk `private`, Org Admin wajib terdaftar di `memberIds`/`managerIds`), atau Team Lead pemilik Space.
     - `canEditInSpace(user, space, teams)` *(konsep `canEditSpaceContent`)* → `canManageSpace` atau (`canViewSpace && space.defaultAccess === 'edit'`).
  2. **Workspace Assets & Strict Personal `My Drive` Invariant:**
     - `canViewAsset(user, asset, spaces, teams)` → **Invarian Privasi Ketat:** Jika `!asset.spaceId && asset.driveSection === 'my-drive'`, hanya `asset.ownerId === user.id` atau tamu yang diundang eksplisit (`asset.guests`) yang diizinkan — **Org Admin tidak memiliki bypass** atas `My Drive` pribadi pengguna lain. Untuk aset dalam Space, evaluasi mengikuti `canViewSpace` atau kepemilikan/undangan tamu.
     - `canEditAsset(user, asset, spaces, teams)` → mewajibkan `canViewAsset`; aset dalam Space mengikuti `canEditInSpace` atau `isExplicitGuestEditor`; aset unspaced `my-drive` / `shared-with-me` hanya dapat diedit oleh owner atau explicit Editor guest.
     - `canMoveAsset(user, asset, spaces, teams)` → External Guest hanya boleh memindahkan aset milik sendiri (`asset.ownerId === user.id`), tidak pernah file bersama/Space.
     - `canShareAsset(user, asset, spaces, teams)` → External Guest dilarang me-reshare aset yang tidak dimilikinya (`orgRole === 'guest'` ditolak jika bukan owner); di dalam `private` Space hanya `canManageSpace` (atau owner) yang boleh membagikan aset.
     - `serverRetrievalCheck(asset, spaces, aiExcludedFolders)` (`store/cachedWorkspaceRows.ts`) → gerbang tunggal retrieval Copilot di web atas baris Workspace dari server: baris hanya ada bila server mengizinkan user melihatnya, Space-nya (bila disebut) wajib ikut terdaftar, dan bebas dari flag `asset.aiExcluded` maupun folder `aiExcluded`; baris tanpa Space yang diketahui ditolak selama ada aturan folder aktif (*fail closed*).
  3. **Projects & Triage:**
     - `canViewProject(user, project, teams)` → `company` (non-guest), `private` (`leadId` atau `memberIds` — tanpa bypass Admin non-member), `team` (Org Admin, `leadId`, `memberIds`, atau anggota `ownerTeamId`).
     - `canManageProject(user, project, teams)` → `leadId`, Org Admin (untuk `private`, tetap wajib terdaftar di `memberIds`), atau Team Lead `ownerTeamId`.
     - `canTriageProject(user, project, teams)` → Org Admin, Project Lead, atau Team Lead `ownerTeamId`.
  4. **Chat, Mail, Calendar, Meetings & Approvals:**
     - `canViewChannel(user, channel)` & `getChannelUnreadCount(channel, userId)` → percakapan Lark-style bersifat *membership-only* (`conversation_members`) dengan unread tracking per pengguna berbasis `last_read_seq` (di prototype: `channel.unreadByUser[userId]`).
     - `canViewEmail(user, email)` → di backend produksi wajib melalui **`mailbox_grants` / `owner_id` eksplisit** (tidak mengandalkan fallback pencocokan string email).
     - `getCalendarEventVisibility(user, event, teams)` → mengembalikan `'full' | 'busy' | 'hidden'`: peserta langsung selalu `'full'`; layer `'rooms'` bersifat `'full'` untuk internal dan `'hidden'` bagi `guest`; `guest` tidak pernah melihat jadwal rekan internal (`'hidden'`); rekan satu `Team` melihat `'busy'` (Free/Busy masked block tanpa judul/lokasi/peserta/catatan).
     - `canViewMeeting(user, meeting)` → hanya `meeting.hostId === user.id` atau `meeting.participantIds.includes(user.id)`.
     - `canViewApproval(user, approval)` & `canDecideApproval(user, approval)` → visibility untuk Org Admin, `requesterId`, atau approver di `chain`; keputusan hanya boleh diambil oleh `approverId` pada step berstatus `'current'`.
  5. **Fail-Closed User Scopes & External Guest Collaborator Graph:**
     - `canViewNotification(user, notification)` → **fail-closed:** mewajibkan `Boolean(notification.recipientId) && notification.recipientId === user.id`.
     - `canViewCopilotSession(user, session)` → **fail-closed:** mewajibkan `Boolean(session.ownerId) && session.ownerId === user.id`.
     - `getCollaboratorIdsForGuest(user, channels, projects, spaces, teams)` → menghitung himpunan pengguna yang berbagi Channel, Project aktif, atau Space yang dapat diakses oleh Guest untuk membatasi Contacts, Chat member/DM picker, dan saran penerima Mail compose.
  6. **First-Class Agents, Channel Intersection RBAC & Sub-View Enforcement:**
     - `canViewAgent(user, agent, teams, projects)` & `canManageAgent(user, agent, teams, projects)` → `personal` bersifat privat ketat (`agent.ownerId === user.id`, tanpa bypass Admin); `team` terbatas untuk anggota `teamId`/Admin; `organization` terbuka untuk internal non-guest; `project` mengikuti `canViewProject`.
     - `getAllowedAgentVisibilities(user)` & `checkAgentChannelCompatibility(agent, channel, users, teams, projects)` → memastikan Agent yang di-`@mention` atau ditambahkan ke sebuah Channel/DM tidak membocorkan konteks di luar anggota yang berhak (termasuk memblokir `External Guest` dari Agent internal).
     - **Sub-View & Cross-Asset Enforcement:** Editor Workspace (`DocView`, `SlideView`, `SheetView`, `FormView`, `BaseView`, beserta tabel/automasi/App Studio Base) menegakkan `canEditAsset` secara read-only dan memvalidasi `canViewAsset` pada aset tertaut (*embedded Base*, *backing form table*, *Co-Viewing meeting doc*) serta `canAccessAdminConsole` untuk rute **Admin Console**.
- **Model Tuple di PostgreSQL (Siap Userset sejak W1):**
  ```text
  (org_id, object_type, object_id, relation, subject_type, subject_id, subject_relation NULL)
  Contoh:
  - (org1, space, sp_product, editor, team, team_eng, member)
  - (org1, doc, d_99, parent, space, sp_product, NULL)
  - (org1, team, team_eng, member, user, u_42, NULL)
  → Evaluasi W1–W3: flat/1-hop | Evaluasi W4+: recursive CTE / userset + LRU cache
  ```
- **Caching & Invalidation:** Cache keputusan permission berbasis TTL pendek + invalidasi instan lewat `EventBus` setiap kali ada perubahan role/sharing/membership.
- **Peran untuk Search & AI RAG:** Menyediakan fungsi `list_objects` / `filter_authorized_objects` agar `achilles-search` dan `achilles-ai` **tidak pernah mengembalikan dokumen tanpa izin**.

---

### 4.3 Custom Rust Chat Engine, Real-Time Gateway & Event Bus (`achilles-realtime`, `achilles-message`, `achilles-blobs`)
Achilles membangun **Chat Engine native di Rust** menggunakan pendekatan **Clean-Room ATM** dari pola terbaik **Lark** (external contacts), **Slack Connect** (connected cross-org channel), **Telegram/Zulip** (monotonic `seq` & catch-up), dan **Centrifugo** (WS fan-out & edge scaling) — tanpa meng-embed server chat pihak ketiga (Matrix/Mattermost/Tinode/Zulip) yang terbebani lisensi AGPL/GPL, E2EE yang bentrok dengan AI/Audit, atau duplikasi RBAC.

- **Arsitektur Inti (Single-Node Lean W1 → Cluster Ready):**
  - **Source of Truth:** PostgreSQL menyimpan seluruh `conversations`, `conversation_members`, `chat_channel_counters` (`fillfactor=70`), dan `messages`.
  - **Pemisahan `RealtimeBus` vs `EventBus` (Durable Outbox):**
    - **Event Ephemeral** (`typing`, `presence`): langsung disiarkan via trait **`RealtimeBus`** (`tokio::sync::broadcast` di W1, zero Redis/broker).
    - **Event Durable Lintas Crate** (`message.created`, `team.created`, `user.invited`, dll.): ditulis ke tabel **`outbox_events`** di dalam transaksi PostgreSQL yang sama (`EventBus`), dibangunkan lewat `tokio::sync::Notify` pada single-node W1. Fan-out pesan baru ke WebSocket **hanya dijalankan pasca-commit** sehingga klien tidak pernah menerima *ghost message* dari transaksi yang rollback.
  - **Jalur Scale-up:** 1-node `tokio::broadcast` + `Notify` (W1) → 2–3 node HA via PG `LISTEN/NOTIFY` (~60-byte `{c, s}` wakeup) → multi-node enterprise via **NATS (Apache-2.0)** (W8), dengan opsi edge gateway **Centrifugo (Apache-2.0)** bila skala koneksi WebSocket/mobile SDK membutuhkannya.
- **Invarian Data & Protokol Chat:**
  - **Jenis Percakapan & Connected Channel:** `conversations.kind = 'channel' | 'dm' | 'ext_dm'` dengan kolom unik global `dm_key TEXT NULL` (`org:{org_id}:{min_u}:{max_u}` untuk DM internal; `ext:{min_u}:{max_u}` untuk DM eksternal 1:1 via `contact_connections`). External 1:1 DM tampil di inbox masing-masing pihak tanpa perlu pindah organisasi; external group chat (W2) memperluas kebijakan tanpa migrasi skema.
  - **Write Idempoten & Urutan Monotonik:** Pengiriman pesan lewat HTTP POST dengan constraint `UNIQUE(conversation_id, client_msg_id)`. Nomor urut `messages.seq BIGINT` per conversation dialokasikan secara atomik di dalam transaksi (`UPDATE chat_channel_counters SET last_seq = last_seq + 1 RETURNING last_seq`). Unread per user dihitung akurat lewat `conversation_members.last_read_seq`. Untuk operasi pembuatan lintas modul di luar Chat (`POST /v1/calendar/events` dan `POST /v1/teams`), server mendukung header `Idempotency-Key` yang didukung tabel `idempotency_keys` (`UNIQUE (org_id, actor_id, scope, request_key)`, SHA-256 `request_hash`, TTL 24 jam dengan pruning terjadwal), memutar ulang sumber daya yang sama pada retry yang identik dan mengembalikan `409 conflict` bila payload berbeda.
  - **Skema W1 Siap Ekstensi W2:** Tabel `messages` sejak W1 menyertakan `thread_root_id UUID NULL` (dengan *partial index* `WHERE thread_root_id IS NOT NULL`), `kind TEXT NOT NULL DEFAULT 'text'` (`CHECK (kind IN ('text', 'system', 'card'))`), dan `payload JSONB NULL`. Di W2 ditambahkan tabel terpisah `message_reactions` serta registry **`CardHandler`** sehingga Approvals (W6) cukup mendaftarkan handler tanpa memodifikasi `achilles-message`.
  - **Keamanan & Keandalan WebSocket:**
    - Autentikasi WS memakai **one-time ticket berumur 30 detik** (`POST /v1/ws-ticket`) + validasi header `Origin` (**tanpa** token di query string URL).
    - **User-Bound Fan-Out & Bounded Queue:** Setiap socket memiliki antrean terbatas; apabila penuh/lag atau reconnect, server mengirim sinyal `{"type":"resync"}` dan klien melakukan *catch-up* lewat `GET /v1/conversations/:id/messages?after_seq=N`.
    - **Screen-Scoped Presence:** Status online/typing hanya berlangganan pada pengguna/percakapan yang sedang tampil di layar aktif (menghindari *broadcast storm* `presence:{org_id}`).
  - **Object Storage Bersama (`achilles-blobs`):** Seluruh file unggahan (lampiran Chat, media ruang rapat, file Drive beserta riwayat versinya, gambar tertanam Docs/Slides, thumbnail, sumber impor dan hasil ekspor Office, rekaman rapat, serta `.eml` & lampiran Email di Track E) disimpan lewat satu klien SigV4 *path-style* lintas Cloudflare R2, SeaweedFS 3.97, dan AWS S3 dengan tata letak kunci per organisasi: `uploads/{org_id}/{blob_id}` (staging single-PUT), `blobs/{org_id}/{blob_id}/{attempt_id}` (objek final imutabel dan target langsung multipart), `egress/{org_id}/{recording_id}.mp4`, serta `exports/{org_id}/{export_id}` (khusus S3 tanpa baris `blobs`, efemeral TTL 24 jam, dibersihkan `blob.gc_exports` via `list_prefix("exports/")`, tidak dihitung kuota). Tidak ada kunci berbasis `sha256` maupun deduplikasi implisit lintas atau dalam organisasi; duplikasi versi aktif dan pemulihan versi Drive memakai ulang `blob_id` lewat foreign key komposit `(org_id, blob_id) ON DELETE NO ACTION`.
    - **Unggah Single-PUT & Multipart:** Rute `/v1/blobs` tetap memakai presigned single-PUT (`ACHILLES_BLOB_MAX_SIZE_BYTES` default 25 MiB, maks 100 MiB, TTL 900 detik, `x-amz-checksum-sha256`, `sha256` non-null) dan `CopyObject` tetap salinan standar yang mempertahankan metadata (`Content-Type` dan `Content-Disposition`) di SeaweedFS 3.97, R2, dan AWS S3. Rute upload-init Workspace memanggil `BlobService::create_with_quota` agar baris `blobs` dan reservasi kuota ditulis dalam satu transaksi; gambar ekstraksi Office memakai `BlobService::create_ready_with_quota` (unggah ke S3 tanpa koneksi DB, lalu insert `blobs` + `BlobQuotaGuard::reserve` dalam satu transaksi dengan rollback dan hapus objek S3 saat `409`); `cancel`, `BlobReclaimHandler` (di dalam savepoint, sesudah `blobs FOR UPDATE` dan pembacaan ulang reservasi), serta setiap jalur penghapusan blob memanggil `BlobQuotaGuard::release` (dengan fast-path `EXISTS` tanpa kunci) sebelum `DELETE FROM blobs`; dan `BlobQuotaGuard::extend` dipanggil sebelum `UPDATE blobs` pada `complete`. Klien Drive beralih di atas 16 MiB (`W4-12m`) ke S3 multipart hingga `ACHILLES_BLOB_MULTIPART_MAX_SIZE_BYTES` (16 MiB hingga 4 GiB, default 1 GiB) yang hanya dimulai lewat upload-init Workspace (`POST /v1/workspace/uploads/multipart`), dengan ukuran part non-akhir tetap 8 MiB (syarat R2), `content-length` bertanda tangan pada setiap URL `UploadPart` (batch TTL 15 menit, tanpa checksum per part), kolom `blobs.upload_kind` (`single` | `multipart`; rute single-PUT termasuk `/download` menolak baris multipart non-`ready` dengan `409 conflict`), status unggahan di `blob_multipart_uploads` (`ON DELETE CASCADE` ke `blobs` agar `blob.reclaim` bekerja, status `open | completing | verifying | ready | failed | aborted`, disertai trigger `AFTER DELETE` untuk status aktif/gagal dengan `ON CONFLICT (storage_key) DO NOTHING` ke `blob_orphan_keys`), `blob_multipart_parts` (FK komposit `(org_id, blob_id)`), dan `blob_orphan_keys` (tanpa FK ke `organizations`, menyimpan `upload_id` opsional), dijaga hook `BlobQuotaGuard` (`reserve`, `release`, `extend`). Penyelesaian multipart memisahkan Tx A (`open -> completing`, commit), S3 `CompleteMultipartUpload`/`HEAD` tanpa koneksi DB, dan Tx B (`extend` sebelum `UPDATE blobs`, `verifying`), lalu verifikasi latar belakang ber-lease (`read_verified_stream` tanpa menahan koneksi DB, maks 5 percobaan, cek ukuran, `sha256`, `sniff::detect_file` yang meloloskan biner tak dikenal sebagai `ready` dengan `detected_type = NULL`, `BlobScanHook`) memindahkan status ke `ready` (`blob.verified`) atau dalam satu tx melepas reservasi (`BlobQuotaGuard::release`), menandai `failed` (`blob.failed`), dan mengantrekan `blob_orphan_keys`. Tidak ada tabel domain yang boleh menautkan blob sebelum `blobs.status = 'ready'` (`FOR SHARE`). Abort klien (hanya dari `open`, idempoten `204` pada `aborted`, `409` pada status lain) dan tugas harian `blob.gc_pending` (untuk `open` dan `completing` kedaluwarsa) menandai `aborted`/`failed`, melepas reservasi, dan mencatat `blob_orphan_keys` dalam satu tx singkat lalu memanggil `AbortMultipartUpload` (dan `DeleteObject` untuk `completing`) pasca-commit tanpa koneksi DB; `blob.gc_pending` juga menguras `blob_orphan_keys`, membersihkan baris `blobs` `pending` kedaluwarsa (single-PUT maupun multipart yatim tanpa baris `blob_multipart_uploads`) beserta objek `uploads/`, serta menyapu `ListMultipartUploads` berumur > 24 jam di bawah `blobs/`. Bagian single-PUT berjalan sebagai tiga loop server, bukan satu job harian, masing-masing di bawah advisory lock sendiri dan hanya bila S3 dikonfigurasi: pengurasan `blob_orphan_keys` tiap 5 menit (maks 100 kunci per putaran, dicoba ulang sesudah 1, 5, 25 menit dst. hingga jeda 24 jam; kegagalan tidak pernah membuat kunci dilepas, hanya kunci yang ternyata dinamai sebuah baris keluar tanpa menghapus objeknya), pembersihan baris `pending` tiap 5 menit sejak satu jam sesudah `expires_at`, dan sapuan harian `uploads/` yang mengantrekan objek berumur > 24 jam tanpa baris `pending`. Sapuan harian `ListMultipartUploads` berjalan sebagai loop keempat dengan advisory lock sendiri: unggahan berumur > 24 jam di bawah `blobs/` yang kuncinya tidak dipegang baris `blob_multipart_uploads` maupun `blobs`, dan yang `blobs`-nya (menurut `org_id` dan `blob_id` pada kunci) tidak `pending`, diantrekan ke `blob_orphan_keys` untuk dibatalkan, paling banyak 1.000 per putaran. Pencocokan memakai kunci dan bukan `upload_id`, karena R2 menulis `upload_id` lain untuk unggahan yang sama di setiap jawaban.
    - **Unduh, Versi Drive, Trash & Kuota:** Unduhan memakai presigned GET dalam respons JSON ber-`Cache-Control: no-store` (tidak pernah di-proxy atau redirect `302`) melalui helper `DownloadOptions` (`disposition`, mode pratinjau Drive, dan `shareLinkId` serta `assetId` opsional pada audit `blob.download_issued`) dengan `response-content-disposition`, `response-content-type`, dan `response-cache-control=private, no-store`, TTL 300 detik (30 hingga 900 detik untuk pemutaran media lewat `ACHILLES_BLOB_MEDIA_DOWNLOAD_TTL_SECONDS` di `W4-12m`), serta `Range` native. Rute Workspace memverifikasi izin aset lewat `achilles-perm`; tautan berbagi (`/share/:token`, wajib login) tidak pernah menyimpan URL storage dan menerbitkan URL 300 detik pasca cek sesi/token (`W4-2c`). Trait lintas-crate `StorageQuotaContributor`, `AssetPurgeHook`, `LegalHoldGuard`, dan `UploadReservationReleaser` tinggal di `achilles-core` (`W4-2a`) dan disambungkan di boot `achilles-server` pada `W4-2d`. Versi file Drive (`workspace_file_versions` dengan FK komposit `(org_id, id, current_file_version_id)` ke `(org_id, asset_id, id)` dan indeks pendukung blob, `version_number = 1` di `W4-2c`, multi-versi dengan batas 200 versi "Keep forever" dan penjarangan 30 hari / 100 versi non-pin di `W4-2e`) dan Trash 30 hari (`workspace.purge_trash` per jam + Empty Trash di `W4-2d`, memperbarui refcount `blob_id` dan `thumbnail_blob_id`, menjalankan `AssetPurgeHook`, serta melewati aset di bawah `LegalHoldGuard`) melepas blob yatim lewat `blob.reclaim` (masa tenggang 24 jam), yang menghapus baris DB dan menjadwalkan job terpisah `blob.delete_object` dalam transaksi yang sama sehingga penghapusan objek S3 selalu berjalan pasca-commit dengan pemulihan job gagal hingga 30 hari (`BLOB_DELETE_OBJECT_RECOVERY_MAX_AGE`). Kuota organisasi `ACHILLES_WORKSPACE_ORG_QUOTA_BYTES` (1 B hingga 10 TiB, default 50 GiB, terpisah dari kuota rekaman) ditegakkan lewat urutan kunci kanonik `(workspace_assets -> blob_multipart_uploads ->) workspace_org_storage -> workspace_upload_reservations -> blobs -> workspace_blob_refs` pada ledger per organisasi (`workspace_org_storage`, `workspace_blob_refs` berpartisi ketat *live-wins* yang menghapus baris saat total ref 0, `workspace_upload_reservations` khusus Workspace yang dilepas saat attach, cancel/abort, `blob.reclaim`, selesai/gagal/batal impor langsung, atau compaction CRDT via `UploadReservationReleaser::release_pinned` tanpa menahan kunci pada compaction teks saja, cek ulang kuota saat attach/impor tanpa reservasi, pembersihan reservasi kedaluwarsa + `blob.reclaim` sebelum menolak `409`, plus `StorageQuotaContributor` di `achilles-crdt` yang menjumlahkan snapshot zstd serta `blobs.size` terdeduplikasi per `blob_id` via `EXISTS`), dengan rekonsiliasi harian dari `workspace_file_versions` dan respons `409 workspace_storage_limit_reached` saat penuh tanpa pernah memblokir compaction CRDT, restore, purge Trash, atau duplikasi Drive 0-byte.
    - **Portabilitas S3:** Tidak bergantung pada bucket versioning, lifecycle rule, maupun `CopyObject` `MetadataDirective=REPLACE` (cleanup sepenuhnya oleh job PostgreSQL). SeaweedFS 3.97 self-host wajib duduk di belakang blok Caddy `:8444` yang menulis ulang `response-content-disposition` dan `response-content-type` ter-allowlist secara independen pada jawaban `200`/`206` `GET`/`HEAD`, mengatur `Cache-Control: private, no-store` pada `200`/`206` `GET`/`HEAD`, serta menambahkan `X-Content-Type-Options: nosniff` dan `Referrer-Policy: no-referrer` tanpa syarat.
  - **Tanpa E2EE (Sengaja, *By Design*):** Enkripsi mengandalkan TLS 1.3 (*in-transit*) + enkripsi *at-rest* server agar **Global Search**, **AI Copilot RAG**, **DLP**, dan **Immutable Audit Logs** dapat berfungsi penuh.
- **Multiplexing Topik pada 1 Koneksi WSS (W1 → W6):**
  - `user:{user_id}` → fan-out event chat (`message.new`, `message.updated`, `read.cursor`), `notify` fail-closed (W2), dan sinyal `resync`.
  - `screen:presence` → langganan *screen-scoped* untuk typing & status online.
  - `base:{table_id}` → delta update baris/view Base secara real-time (W6+).
- **Socket Biner Terpisah untuk CRDT (W4+):**
  - `GET /v1/crdt/{assetId}/ws` → socket biner terpisah pada `SocketRegistry` yang sama untuk frame Yjs/`yrs` Docs, Sheets, dan Slides, dengan state awal lewat HTTP GET.

---

### 4.4 Real-Time CRDT Collaboration (`achilles-crdt`, `achilles-collab`)
- Menggunakan **`yrs`** (implementasi Rust resmi dari protokol Yjs) di server dan **`Yjs`** di React.
- **Manajemen Room & Batas Kapasitas (`achilles-collab`):** Mengelola room WebSocket per dokumen dengan batas kapasitas terkendali (`max_rooms` 1.000 global, `max_rooms_per_org` default 500 per organisasi; sementara batas socket dokumen per pengguna `max_document_sockets_per_user` 32 ditegakkan di `achilles-realtime` `GatewaySettings`) serta revokasi akses langsung dari outbox (`4403`) saat izin berubah.
- **Alur Penyimpanan (PostgreSQL untuk jalur panas, siap tiering asinkron ke S3):**
  1. Setiap perubahan dikirim sebagai *binary delta update* ke `achilles-crdt`, di-broadcast ke kolaborator lain (`< 50ms`), dan di-append ke tabel `crdt_updates` (append-only di PostgreSQL, dengan `seq` tanpa celah per aset dan `generation` yang diambil di bawah kunci baris kepala aset, dan autovacuum yang disetel).
  2. *Background worker* menjalankan **Compaction** dengan ambang yang peka ukuran (idle 30 detik untuk dokumen kecil; ambang jumlah atau byte delta relatif terhadap ukuran snapshot untuk Sheet besar, ditambah saat batas checkpoint atau editor terakhir keluar) agar amplifikasi tulis TOAST dan WAL tetap terkendali. Penggabungan delta berjalan di luar transaksi, lalu commit dalam **1 transaksi PostgreSQL** dengan mengunci baris kepala aset (`FOR UPDATE`): memastikan `generation`, `compacted_seq`, dan `current_snapshot_id` masih sama dengan saat penggabungan dimulai (jika berubah, hasil gabungan dibuang lalu dicoba lagi), menyisipkan baris snapshot zstd baru (`kind = 'working'` atau `'checkpoint'`), memindahkan `current_snapshot_id` ke baris itu, menghapus baris kepala lama hanya jika `kind = 'working'`, memajukan `compacted_seq` **tanpa** menaikkan `generation` atau mengirim `4409` (kolaborator aktif dan klien offline tetap merge bebas konflik), menghapus delta hingga `compacted_seq`, memperbarui pin blob snapshot, dan menulis `asset.content_updated` ke `outbox_events` untuk **Search** dan **AI RAG**. *Checkpoint* permanen (`kind = 'checkpoint'`) hanya dibuat dengan jeda lebih kasar (sekitar 10 sampai 15 menit pengeditan, saat editor terakhir keluar bila masih ada delta atau kepala masih `working`, dan sebelum restore) untuk membatasi kapasitas tersimpan, kuota, dan ukuran backup. Gambar dan file yang disisipkan tetap di S3 lewat `achilles-blobs`.
  3. *Version History* menampilkan *named snapshots* (`kind = 'named'`, selalu disimpan) dan *automatic checkpoints* (`kind = 'checkpoint'`, baris `working` tidak pernah tampil) yang dijarangkan sesuai kebijakan retensi per organisasi (default: semua checkpoint 24 jam, harian 30 hari, mingguan hingga jendela 90 hari, dengan hook lewati untuk *legal hold* W8-3). Baris kepala aset mengikat `current_snapshot_id` dengan foreign key `ON DELETE NO ACTION` yang tidak deferrable (penghapusan organisasi tetap cascade), sehingga penjarangan tidak pernah menghapus state aktif dokumen yang lama tidak diedit. Server menjalankan penjarangan 10 menit setelah boot lalu tiap jam, dan menghitung usia sejak sebuah versi berhenti menjadi state aktif (setelan per organisasi ada di `crdt_version_retention`, tanpa baris berlaku default). Yang dihapus hanya checkpoint yang sudah lewat 24 jam dan bukan yang terbaru pada hari UTC-nya (sampai 30 hari) atau minggu ISO-nya (sampai 90 hari), serta semua checkpoint yang lebih tua dari itu. Versi bernama, snapshot yang ditunjuk kepala, baris `working`, dan aset di bawah *legal hold* tidak pernah dihapus. **Restore** menggabungkan delta yang tertunda di luar transaksi lebih dulu, lalu berjalan dalam satu transaksi yang mengunci baris kepala (`FOR UPDATE`), memastikan `generation`, `current_snapshot_id`, `compacted_seq`, dan `last_seq` belum berubah (jika berubah, gabungkan ulang, paling banyak tiga kali; percobaan keempat menggabungkan di bawah kunci itu supaya orang yang terus mengetik tidak menahan restore, dengan kerja di bawah kunci paling lama 2 detik lalu menyerah dengan `503`), mengecek target snapshot masih ada (`404 not_found` jika sudah dijarangkan atau tidak ada), menyimpan state aktif pra-restore sebagai `checkpoint` (merge bila masih ada delta, atau promosi baris `working`), menghapus `crdt_updates` lama, memindahkan `current_snapshot_id` ke target, menaikkan `generation` dan mereset `last_seq` serta `compacted_seq` ke 0 untuk generation baru, dan menulis `asset.content_updated`; setelah commit, server membuang state room dari generation lama saja dan mengirim close `4409` agar klien aktif dan offline memuat ulang. Hanya restore yang menaikkan `generation`.
  4. Metadata `crdt_snapshots` (`org_id`, `kind`, `size_bytes`, `sha256`, `compression`, `storage_backend` `pg` atau `s3`, `storage_key`) dipisah dari isi `crdt_snapshot_payloads` (kolom `STORAGE EXTERNAL`), dan isi serta identitas konten (`sha256`, `size_bytes`, `compacted_seq`, `generation`) tidak pernah berubah setelah ditulis; hanya metadata yang bergerak (`kind` maju `working` ke `checkpoint` ke `named`, `name`, dan `storage_backend`/`storage_key` saat tiering). Isi snapshot dibaca lewat trait internal `SnapshotStore`, dan *trigger* `AFTER DELETE` pada `crdt_snapshots` mencatat `storage_key` yatim, supaya *worker* tiering asinkron nanti bisa memindahkan snapshot `checkpoint` atau `named` yang dingin maupun Sheet besar (> 1 MiB) ke S3 tanpa mengubah transaksi compaction maupun API. Byte snapshot dihitung ke kuota penyimpanan organisasi tanpa pernah memblokir compaction atau restore.
  5. Alasan memulai di PostgreSQL: jalur tulis panas dalam satu transaksi tanpa pembersihan objek yatim di jalur kritis, membuka dokumen tanpa round-trip WAN ke R2, dan self-host single-node yang sederhana. Tiering ke S3 diaktifkan saat volume snapshot membuat `pg_dump`, WAL, atau waktu PITR dan restore melewati anggaran operasional, dan setelah backup bucket (W4-11) berjalan.

---

### 4.5 Unified Base, Flow (Approvals + Automation) & Agile Tasks (`achilles-base`, `achilles-flow`, `achilles-tasks`, `achilles-base-apps`)
Sesuai keputusan PRD (**Pisah di UI, Satu di Engine**) dengan batas crate tanpa tumpang tindih:

- **Relational Multi-Table Engine (`achilles-base` — W6):**
  Pendekatan **Hybrid Typed-Metadata + Indexed JSONB** (lebih aman & ringan dari `ALTER TABLE` liar untuk multi-tenant, tapi jauh lebih cepat dari EAV murni):
  - `bases` → `base_tables` (multi-tabel per Base, misal `accounts`, `initiatives`, `milestones`) → `base_fields` (definisi tipe kolom `PK`, `FK`, `Text`, `Select`, `Currency`, `Person`, `Date`, `Rollup`, `AI Field` via plugin `FieldComputer` di W7, formula AST) → `base_views` (gate W6: **Grid, Kanban, Calendar, Form** + API `aggregate(table, group_by, metric)` tetap; Gantt interaktif & custom Dashboard widget di W7).
  - `base_records` menyimpan `data JSONB` dengan **GIN index** + kolom *generated/indexed* untuk field yang sering di-filter/sort, serta tabel relasi khusus `base_record_links` dan index Foreign Key (`account_id`, `record_id`) untuk *1:N Relation / Lookup / Rollup* (count & sum agregasi lintas tabel) berkecepatan tinggi.
  - **Schema ER Introspection:** Endpoint metadata mengekspor graf relasi (`tables`, `fields`, `foreign_keys`, `rollups`) untuk merender **Visual Schema ER Diagram** dan validasi integritas di runtime.
  - *(Opsional Optimasi Skala Besar):* Tabel dengan >100.000 baris bisa dipromosikan otomatis ke partisi PostgreSQL khusus.
- **Built-in App Studio Runtime (`achilles-base-apps` — W7):**
  - Menyimpan definisi aplikasi di tabel `base_apps` (`id`, `org_id`, `base_id`, `name`, `layout`, `source_tables[]`, `widgets_json`, `prompt_history[]`, `share_slug`, `published`).
  - **AI Prompt & Manual Compiler:** Request *Prompt AI* (`achilles-ai` via `Rig`) atau perubahan *Manual Builder* menghasilkan/memperbarui skema deklaratif aplikasi (*Client Portal*, *Delivery Pipeline*, *KPI Tracker*, *Intake Hub*) beserta preview kode TypeScript/React berbasis **`@achilles/base-sdk`** (`useBaseTable`, `createRecord`, `updateRecord`).
  - **Sandboxed Artifact Canvas & ReBAC CRUD API:** Seluruh operasi baca/tulis dari **Live App** melewati REST/WebSocket endpoint `achilles-base-apps` yang diverifikasi langsung oleh **`achilles-perm` (ReBAC)** sehingga aplikasi tidak pernah membocorkan baris/kolom di luar hak akses user.
  - **Published App Routing:** Aplikasi berstatus `published = true` dapat diakses melalui rute `/apps/:slug` (internal org atau scoped guest token sesuai kebijakan Admin).
- **Forms (`achilles-base` — W6):** Saat user membuat Form baru (`+ New Form`), sistem otomatis membuat 1 `form_definition` (layout halaman, *branching logic*, branding, mode anonim/kuis) yang terikat 1:1 dengan 1 `base_table`. Setiap respons form langsung menjadi baris di `base_records`.
- **Unified Flow Engine — Automation & Approvals (`achilles-flow` — W6):** Menggabungkan Automation Runner dan Approvals State Machine dalam satu engine agar tidak terjadi duplikasi mesin workflow. Sebuah `approval_template` mengikat 1 `form_definition` + 1 `approval_flow_graph` (node: *Direct Manager dari Contacts, Role/User spesifik, Parallel, Conditional Branch, Delegasi OOO dari Calendar*) + 1 `base_table` arsip. Saat diajukan, `achilles-flow` mengirim **Interactive Approval Card** ke **Message** melalui registry `CardHandler` (tanpa memodifikasi `achilles-message`), lalu mencatat keputusan ke `base_records` + `audit_logs`.
- **Agile Sprint/Issue Engine, Triage Flow & My Tasks (`achilles-tasks` — W5):**
  - **My Tasks Aggregator (`TaskSource` Registry) & UTC-Safe Date Engine:** Tabel `tasks` bertindak sebagai *Unified Action Hub* lintas modul lewat trait `TaskSource` (`personal | message | issues` dan `doc_checkbox` di W5, karena Docs sudah ada sejak W4; `base_record`, `meeting_action`, `mail` mendaftarkan dirinya saat wave/track terkait aktif tanpa membuka ulang kode `achilles-tasks`). Tanggal jatuh tempo dinormalisasi dalam format ISO `YYYY-MM-DD` tanpa pergeseran timezone (`Today / Upcoming / Overdue / Completed`).
  - **Issue Triage & Provenance Audit Trail:** Mendukung status `triage` (termasuk *General Triage Auto-route* serta intake dari **Chat** & **Mail**), status `declined`, view **Reported by Me**, serta `activity_log` dan *provenance* yang merekam pelapor, sumber asal, dan keputusan Accept/Decline.
  - **Jira-Level Agile Projects (`task_projects`):** Mendukung `owner_team_id?` (kepemilikan opsional oleh satu `Team`, tetap lintas-fungsi untuk assignee), `default_space_id?` (UUID opaque nullable, divalidasi via `SpaceDirectory` dari Workspace W4), prefix key (`WEB`, `Q4L`, `ONB` + counter sequence untuk `issue_key` unik), `task_sprints` (`active | planned | completed`, *Sprint Goal*, rentang tanggal), hierarki `issue_type` (`epic | story | task | bug` dengan `epic_id`, `start_date`, `due_date` untuk **Multi-Month Segmented Epic Timeline**), `story_points`, `labels[]`, `task_subtasks`, `task_dependencies` (`blocked_by_key`), dan `task_comments`.

---

### 4.6 Office Engines (`achilles-docs` [W4] & `achilles-office` [W4])
1. **Docs (`achilles-docs` — W4):**
   - **Frontend:** Custom Block Editor di atas **Tiptap Core / ProseMirror (MIT)** + `Yjs`. Node kustom untuk *Slash Menu*, *Callout*, *Mermaid*, *Checklist (sync ke My Tasks via `TaskSource`)*, dan *Live Embed* (Sheets Chart & Base View lewat Track O setelah W6).
   - **Backend (Rust):** `yrs` sync, komentar terikat *relative position* Yjs (tidak bergeser saat teks diedit), serta validasi skema dan konversi Markdown lewat `achilles-doc-codec` (crate Rust murni yang sama dikompilasi ke WebAssembly untuk browser); PDF lewat print stylesheet browser; impor/ekspor `.docx` di `achilles-office` (W4).
2. **Sheets (`achilles-office` — W4, `IronCalc` Pure Rust + WASM):**
   - **Frontend:** Custom **HTML5 Canvas Grid** (virtualized untuk ratusan ribu sel tanpa lag DOM) berkomunikasi dengan **`IronCalc` yang dikompilasi ke WebAssembly (WASM)** di dalam **Web Worker** — sehingga recalculation formula berjalan lokal secepat native tanpa memblokir UI thread.
   - **Backend (Rust):** Menjalankan crate **`IronCalc`** yang sama untuk validasi server-side, kolaborasi *cell delta sync*, *import/export `.xlsx`*, dan pembacaan data oleh **AI Copilot** (sehingga hasil formula di frontend & backend 100% identik!).
3. **Slides (`achilles-office` — W4):**
   - **Frontend:** Scene-graph slide berbasis JSON + `Yjs` dirender di Canvas/SVG (mendukung snap/alignment, master slide, presenter mode, dan *live widget* chart dari Sheets/Base).
   - **Backend (Rust):** Penyimpanan aset media, impor (subset terdokumentasi) dan ekspor `.pptx` lewat crate OOXML Rust; PDF lewat print stylesheet browser.
4. **Penyimpanan Media, Impor, dan Ekspor Office (`achilles-blobs` & `achilles-office`):**
   - **Gambar Tertanam:** Gambar raster pada Docs dan Slides diunggah lewat upload-init Workspace / `achilles-blobs` (reservasi kuota Workspace ditahan sampai dipin snapshot `achilles-crdt` dan dilepas via `UploadReservationReleaser::release_pinned`; bila tanpa reservasi, penautan mengecek ulang kuota penuh di bawah `workspace_org_storage FOR UPDATE` dan menulis reservasi 1 jam dalam transaksi yang sama; batas `ACHILLES_BLOB_MAX_SIZE_BYTES` default 25 MiB, pemeriksaan dimensi header `<= 16384x16384 px`, raster terverifikasi sniff, tidak pernah SVG), dihitung satu kali per `blob_id` unik via `EXISTS` pada kontributor kuota CRDT, dan dilayani lewat URL inline 300 detik dengan penyegaran malas di klien.
   - **Impor Aman & Terbatas:** Klien mengunggah file sumber lewat upload-init Workspace / `achilles-blobs` lalu mengirim `blobId` (`ready` dan milik pemanggil, dicek `FOR SHARE`; cek ulang kuota bila tanpa reservasi). Server memvalidasi kepemilikan, magic bytes (`sniff::detect_file`), batas ukuran (`.csv` 10 MiB; `.docx` 25 MiB terkompresi / 100 MiB dekompresi aktual; `.xlsx` dan `.pptx` 50 MiB / 200 MiB dekompresi aktual), serta pengaman zip dan XML (penghitung byte dekompresi streaming lintas seluruh entri tanpa mempercayai ukuran di header ZIP, maks 2.000 entri, rasio ekspansi maks 100:1 setelah 1 MiB, DTD dan ekspansi entitas XML dimatikan dengan uji regresi Billion Laughs dan XXE). Proses parse dijalankan di belakang semafor terbatas di `crates/achilles-office` (infrastruktur bersama dari `W4-6a`; `ACHILLES_OFFICE_MAX_CONCURRENT_JOBS` rentang `1..=16`, default 2 untuk VM 8 GB; batas tunggu antrean 10 detik dengan `503 unavailable` dan `Retry-After: 10`; job asinkron `202` mengikuti `docs/conventions.md` dengan status `queued | running | succeeded | failed | cancelled` dan kode kesalahan `400`/`413`/`415`). Gambar raster hasil ekstraksi (`<= 10 MiB` per gambar, `<= 16384x16384 px`, maks 200 gambar dan total 100 MiB per impor, tidak pernah SVG) memesan kuota secara atomik lewat `BlobService::create_ready_with_quota` (memakai `sniff::detect_file` agar GIF didukung, rollback dan hapus objek S3 saat `409`), dipin snapshot pertama (melepas reservasi via `release_pinned`), dan saat gagal/batal melepas reservasi serta menjadwalkan `blob.reclaim`; sumber impor langsung melepas reservasi via `BlobQuotaGuard::release` dan dijadwalkan ke `blob.reclaim` dalam transaksi yang sama saat selesai, gagal, atau dibatalkan.
   - **Route Impor:** `POST /v1/office/imports` `{blobId, format, title?, spaceId?}` menjawab `202` dengan job; permintaan yang sama dari orang yang sama menjawab `200` dengan job itu, nilai lain untuk `blobId` yang sama `409`. `GET /v1/office/imports/{importId}` dan `POST .../cancel` hanya untuk pemulai job (orang lain `404`, job selesai tidak bisa dibatalkan: `409`). Format tanpa importer terdaftar di server `400` pada `/format`; capability `office.import` hanya diumumkan bila proses anak lulus uji saat boot. Dokumen, sheet, dan slide adalah jenis tertutup, jadi server tidak menawarkan format apa pun, start menjawab `400` pada `/format`, dan capability `office.import` tidak diumumkan. Per orang paling banyak satu job berjalan dan sepuluh menunggu (`429`). Saat settlement server memeriksa ulang hak orang itu atas Space tujuan, lalu membuat aset dan snapshot pertamanya dalam satu transaksi. Lease 3 menit: job yang servernya hilang antre ulang sekali, job yang proses anaknya dibunuh dari luar antre ulang dua kali. Sumber yang sedang diimpor tidak bisa ditambahkan ke Drive dan reservasinya tidak dipangkas.
   - **Ekspor Efemeral & Tanpa Sidecar Berat:** Ekspor `.docx`, `.xlsx`, `.csv`, dan `.pptx` berjalan di belakang semafor yang sama (batas 100 MiB OOXML, 50 MiB `.csv`), ditulis melalui API efemeral khusus-S3 `exports/{org_id}/{export_id}` di `achilles-blobs` (`Content-Type: application/octet-stream` dan `Content-Disposition: attachment`, TTL 24 jam lewat `blob.gc_exports`, dibatasi laju, tidak masuk kuota organisasi), mengembalikan URL `attachment` 300 detik, dan mencatat audit `workspace.export_created`. Ekspor Markdown tetap di `achilles-doc-codec` dan ekspor PDF memakai print stylesheet browser; tidak ada LibreOffice, ImageMagick, Ghostscript, maupun Chromium headless di server.

---

### 4.7 Meetings, Calls & Media Plane (`achilles-meetings` — W3)
WebRTC SFU adalah bagian paling sensitif terhadap jaringan (NAT/TURN, simulcast, packet loss). Karena media plane tidak bergantung pada LLM, modul Meetings semula dipisahkan sebagai **Track M**; sejak restrukturisasi wave v1.7 ia menjadi bagian **W3** bersama Calendar dan Calls (karena Calendar dan Meetings saling bergantung, dan wave tidak boleh bergantung pada track), dengan isolasi lewat trait `MediaPlane` tetap dipertahankan (tanpa memblokir Core Spine). Interaksi media dibungkus dalam trait `MediaPlane`:

```rust
#[async_trait]
pub trait MediaPlane: Send + Sync {
    async fn create_room(&self, room_id: &str, config: RoomConfig) -> Result<()>;
    async fn issue_join_token(&self, room_id: &str, user: &ParticipantInfo) -> Result<String>;
    async fn start_recording(&self, room_id: &str, output_s3_key: &str) -> Result<RecordingId>;
    async fn stop_recording(&self, recording_id: &RecordingId) -> Result<()>;
    async fn mute_participant(&self, room_id: &str, user_id: &str) -> Result<()>;
}
```

- **Implementasi Opsi A (Pragmatis Cepat — Rekomendasi W3):** Adapter ke **LiveKit Server (Apache-2.0)** khusus untuk *media routing (SFU)* dan *recording (`egress`)* yang menyimpan rekaman ke `achilles-blobs`. Seluruh auth, akses wajib akun, lobi, integrasi field `conference` Calendar, dan kontrol izin tetap dikuasai penuh oleh **Rust**.
- **Implementasi Opsi B (Pure-Rust R&D):** Adapter ke SFU internal Rust berbasis **`str0m` (MIT/Apache-2.0)** jika di fase lanjut ingin *100% single-language stack*.
- **Decoupled AI Minutes Event (`meeting.recording_ready`):** `achilles-meetings` tidak mengandung STT maupun LLM; ia hanya memancarkan event `meeting.recording_ready` lewat `outbox_events`. Saat **W7 (`achilles-ai`)** aktif, konsumen AI mengambil rekaman, menjalankan STT (*speaker diarization* per `user_id`), merangkum **Keputusan & Action Items**, dan mendorongnya ke Docs/Tasks/Base secara otomatis.

---

### 4.8 Search & Permission-Aware AI Copilot (`achilles-search`, `achilles-ai`)

```mermaid
flowchart LR
    Q["User Prompt / Search Query"] --> Auth["1. Resolve User Scopes (achilles-perm)"]
    Auth --> Hybrid["2. Hybrid Retrieval (Org + Allowed Scopes Only)"]
    subgraph Retrieval
        Tantivy["SearchBackend: PG FTS W5 -> Tantivy W7"]
        Vec["PostgreSQL pgvector (Semantic W7)"]
    end
    Hybrid --> Tantivy
    Hybrid --> Vec
    Tantivy --> RRF["3. Reciprocal Rank Fusion + Strict ACL Double-Check"]
    Vec --> RRF
    RRF --> Guard["4. Exclude 'AI-Excluded' / DLP Confidential Items"]
    Guard --> Rig["5. Rig Rust LLM Orchestrator (Cloud / BYOK / Private LLM)"]
    Rig --> Out["6. Streaming Answer + Clickable Citations + Action Proposal (HITL)"]
```

- **Unified Search Trait & Event-Driven Indexing:** `achilles-search` mengekspos satu trait **`SearchBackend`** yang mengonsumsi event langsung dari `outbox_events` (bukan kode indexing tersebar per modul). Di **W5** memakai backend **PostgreSQL FTS** (`simple + unaccent + pg_trgm`) agar zero infra tambahan; di **W7** menambahkan backend **Tantivy** + **PostgreSQL `pgvector`** secara transparan. Seluruh filter ACL wajib melewati `achilles-perm::list_objects` (dengan pengecualian `ai_excluded = true`).
- **Zero-Leak Security Guarantee (`serverRetrievalCheck` & `filterCitations`):**
  1. **Pre-filter:** Query Tantivy & `pgvector` hanya mencari pada `org_id` yang sama, `space_id` yang diizinkan user (`canViewSpace`), kepemilikan pribadi (`My Drive` tanpa bypass Admin), serta aset/folder yang tidak bertanda `ai_excluded`. Bila **Opt-In Project Scope** aktif (`activeProjectScope`), retrieval memfilter aset (`projectIds`) dan task (`projectId`) sesuai proyek aktif.
  2. **Post-filter Verification & Zero-Leak Refusal:** Sebelum potongan teks (*chunk*) masuk ke prompt LLM, `achilles-perm` memverifikasi ulang hak akses objek secara real-time. Jika prompt menyasar dokumen yang ditolak oleh pemeriksaan akses AI (`serverRetrievalCheck` di web, `achilles-perm` di server; karena Private Space, Team Space lain, `My Drive` pengguna lain, atau `ai_excluded`), sistem **menolak tanpa membocorkan judul, angka anggaran, ataupun sitasi**, dan langsung mencatat event audit **`COPILOT_RETRIEVAL_BLOCKED`** (`outcome: BLOCKED`).
  3. **Cross-Module Citation Filter (`filterCitations`):** Sebelum respons Copilot dirender ke UI, setiap kandidat `CopilotCitation` divalidasi ulang per modul:
     - `workspace` → cek `serverRetrievalCheck` + kecocokan `scopedProject` (`asset.projectIds`)
     - `tasks` → cek `canViewProject` + kecocokan `scopedProject` (`task.projectId`) atau kepemilikan/triage
     - `chat` → cek `canViewChannel` (`memberIds.includes(user.id)`)
     - `mail` → cek `canViewEmail`
     - `approvals` → cek `canViewApproval`
     - `meetings` → cek `canViewMeeting`
- **Model Agnostic (`Rig` Rust Crate):**
  - Mendukung per-tenant LLM routing: **Achilles Managed Cloud**, **BYOK (OpenAI / Anthropic / Gemini API Key milik klien)**, atau **Private / Self-Hosted Endpoint (vLLM / Ollama OpenAI-compatible)** di jaringan internal enterprise.
- **Tool Calling & Human-in-the-Loop (HITL):** Copilot dapat memanggil *internal tools* (misal `find_free_calendar_slot`, `create_task_draft`, `generate_base_schema`). Tool yang bersifat **read-only** berjalan otomatis, sedangkan tool yang **menulis/mengirim data** mengembalikan *Action Proposal Card* di UI agar user mengklik **Confirm** terlebih dahulu (dengan daftar peserta/lokasi rapat otomatis mematuhi isolasi External Guest).
- **Fail-Closed & Project-Scoped Copilot History:** Percakapan Copilot disimpan per sesi (`copilot_sessions` dengan wajib `ownerId` + opsional `projectId` dan `copilot_messages`), divalidasi fail-closed oleh `canViewCopilotSession`, dan memanfaatkan `description` / `instructions` dari proyek yang sedang di-scope sehingga user dapat berpindah antar-riwayat percakapan yang terisolasi bersih per persona dan proyek.

---

### 4.9 Frontend Architecture (`apps/web` — Vite + React)
- **Strict Module Isolation & Code Splitting:** Setiap modul di `src/modules/*` di-lazy-load via `React.lazy()`. User yang membuka **Message** hanya mengunduh bundle shell + message (~ringan dan cepat), tanpa memuat Canvas Sheets/Slides atau WASM `IronCalc`.
- **Navigation Shell, TopBar & AI Dock Architecture:**
  - **Unified TopBar (`56px`):** Menampilkan tombol Home, **Global Back/Forward History (`Alt+←` / `Alt+→`)** berbasis `NavSnapshot` (maks. 50 item dengan `restoreSnapshot` sanitasi RBAC), **Dynamic Clickable Breadcrumbs**, **Mode Switcher** (`Live Prototype` ↔ `Requirements & Architecture`), **Opt-In Project Scope Switcher** (`All Projects` vs proyek aktif), serta tombol **Copilot (`⌘J`)**.
  - **Lark-Style Collapsible Navigation Sidebar (`220px` ↔ `64px`):** Menampung User Avatar/Presence + **5-Persona Live RBAC Switcher** (`Org Admin`, `Team Lead · Eng`, `Team Lead · Finance`, `Member · Eng`, `External Guest`), tombol `+` Quick Create, **Global Search (`⌘K`)**, daftar modul 1-klik (Admin Console disembunyikan otomatis untuk non-admin), dan Workspace Footer card.
  - **2-State Agentic-First Home (`HomeModule.tsx`):**
    1. *Overview State:* Greeting, DND toggle, indikator & edit **Opt-In Project Scope**, inline Copilot prompt composer + `@Agent` Selector + Scope Selector (`All | Files | Tasks | Chat & Mail`) + History menu, serta panel *Inbox* (`All | Mentions | Approvals`), *Today* (Schedule & Tasks), dan *Recent Files*.
    2. *Conversation State:* Kanvas chat Copilot inline berlayar penuh dengan *Overview Rail* ringkas di sisi kanan.
  - **First-Class Agents Studio & Cross-Module Invocation (`AgentsModule.tsx`, `AgentDialog.tsx`):** Menyediakan direktori scope-terfilter (`Personal | Team | Organization | Project`), **Playground** terisolasi, builder dengan filtering knowledge base per persona, serta integrasi langsung di **Command Palette (`⌘K`, instant `0ms`)**, **Contacts → AI Agents**, **Home**, dan **Chat** (`@mention` popover + Agent DM).
  - **Contextual Module Sidebar (`264px`, collapsible):** Panel sekunder khusus konteks modul (daftar percakapan Lark-style Chat ber-`unreadByUser`, folder Mail, **Drive & Flat Spaces**, scope Tasks/Projects dengan **Team Filter**, **Agents**, dan **Admin → Teams & Spaces**) dengan header `56px` sejajar rata (*flush*) dengan header modul.
  - **Workspace Live Card Thumbnails, Multi-Project Linking & Sub-View Read-Only Enforcement:** `AssetThumbnailPreview` merender cuplikan konten langsung di Grid view (termasuk blur + badge *Confidential* untuk aset `aiExcluded`), `LinkToProjectDialog` mengelola relasi *many-to-many* `projectIds[]`, dan `WorkspaceModule` meneruskan `canEditAsset` ke `DocView`, `SheetView`, `SlideView`, `FormView`, serta `BaseView` (beserta sub-modulnya) sambil memvalidasi `canViewAsset` pada setiap *embedded Base*, *backing form*, dan *co-viewed meeting doc*.
  - **2-Bar Minimalist Base Header & Progressive Disclosure:** Header `BaseView` dipadatkan menjadi 2 baris ringkas dengan metadata relasional, jumlah record, dan AI quick action diakses via hover `Info` Popover (`@base-ui/react/popover`).
  - **Viewport-Centered Floating & Dockable Copilot (`bottom` ↔ `right`):** Di luar Home, tampil sebagai *viewport-centered floating frosted-glass widget* terhadap area `<main>` (tersembunyi otomatis saat collapsed di `Chat` agar tidak menghalangi input) dan dapat di-dock ke panel kanan `380px`.
- **Design System & Accessibility Standards:**
  - **Typography & Density:** Font `Geist` (UI) & `Geist Mono` (angka tabular, shortcut, metadata); standar industri `14px` (`text-sm`) untuk body/list/sidebar/input, `12px` (`text-xs`) untuk metadata, `18px` (`text-lg`) untuk judul modul, dan tinggi kontrol standar `36px` (`h-9`).
  - **Monochrome-First + Single Steel-Blue Accent:** Permukaan netral tenang dengan satu aksen primer biru baja (*zero decorative purple/violet*), mendukung Light/Dark mode dengan `color-scheme` sinkron.
  - **Accessible UI Primitives:** Seluruh overlay, menu, popover, dialog, dan select menggunakan primitive headless terverifikasi (`@base-ui/react`, `cmdk`, `sonner`) — tanpa native `<select>` mentah dan dengan dukungan *keyboard focus* serta perangkat sentuh (*touch fallback*).
- **State Management Separation:**
  - *Server State (REST):* **TanStack Query** (caching, optimistic updates, invalidasi otomatis dari WebSocket event).
  - *Real-Time Collaborative State:* **Yjs** (Docs, Slides).
  - *UI & Workspace State:* **Zustand** (navigasi sidebar, context panel, Copilot dock/sessions, `activeProjectScope`, DND state).
- **Performance untuk Data Besar:**
  - *Message list*, *Drive file tree*, dan *Base Grid* wajib menggunakan **virtual scrolling** (`@tanstack/react-virtual` atau custom Canvas untuk Sheets/Base besar).
  - *Heavy Computation* (`IronCalc` WASM, Markdown/Mermaid parsing, client-side encryption/watermark) dijalankan di **Web Worker**.
- **Balanced UX Shell:** Mendukung *Split-View* (misal buka **Message** di kiri sambil edit **Docs/Base** di kanan, atau buka **Meetings** video kecil sambil berkolaborasi di **Docs**).

### 4.10 Data Source Adapter, Schedule Config & Event-Driven Automation (`apps/web/src/data`, `apps/web/src/lib/schedule.ts`)
- **Batas Adapter (`WorkspaceDataSource`):** Seluruh data awal workspace masuk melalui satu kontrak di `src/data/dataSource.ts`. Tipe `WorkspaceSnapshot` mendefinisikan bentuk data (users, teams, spaces, assets, channels, meetings, approvals, agents, baseAutomations, dan lainnya). `WorkspaceDataSource` (`id`, `mode: 'demo' | 'api'`, `loadInitialSnapshot`) adalah titik sambungnya. Implementasi default `seedWorkspaceDataSource` memuat data demo tenant `RantAI` (domain `rantai.test`) dari `seedData.ts`.
- **Migrasi ke Backend Nyata:** Mengganti data demo dengan REST, GraphQL, atau database cukup dengan membuat adapter baru yang mengembalikan `WorkspaceSnapshot`. Komponen UI tidak perlu diubah. `WorkspaceOrganization` menyimpan identitas tenant beserta `calendarSettings`, dan `resolveApprovalRoute` menyimpan aturan routing persetujuan (atasan langsung, Team Lead, review Finance) di satu fungsi.
- **Tanggal ISO & Schedule Engine (`src/lib/schedule.ts`):** Tanggal event disimpan sebagai string ISO `YYYY-MM-DD` di `CalendarEvent.date`. Field `dayIndex` (0 = Senin sampai 6 = Minggu) hanya tersisa sebagai field kompatibilitas dan bertanda `@deprecated`. `parseIsoDate` membuat tanggal lokal pada pukul 12:00 agar pergeseran zona waktu tidak mengubah hari. `addDays`, `addMonths`, `getWeekDates`, dan `getMonthGridDates` menghitung navigasi dan grid kalender dari tanggal nyata, dengan `weekStartsOn` dari pengaturan organisasi. Jam kerja tidak lagi di-hardcode: `clampEventSlot`, `getStartTimeOptions`, dan `getHoursRange` menerima `workStartHour` dan `workEndHour` sebagai parameter. Nilai 09:00 dan 18:00 hanya menjadi default parameter.
- **Pengaturan Organisasi & Data Ruang:** `OrganizationCalendarSettings` (`workingDays`, `workStartHour`, `workEndHour`, `weekStartsOn`, `holidays`) disimpan di `WorkspaceOrganization.calendarSettings`. `CompanyHoliday` (`id`, `date`, `name`, `kind: 'public' | 'company'`) berada di dalam `holidays`. `MeetingRoom` (`id`, `name`, `floor`, `capacity`, `equipment`, `color`, `approvalRequired`, `notes`) berada di `WorkspaceSnapshot.meetingRooms`, dan `CalendarEvent.roomId` mereferensikan ruang tersebut. Bentuk ini siap dipetakan ke PostgreSQL pada backend Rust Modular Monolith: `organizations.calendar_settings`, `meeting_rooms`, dan `calendar_events`. Daftar libur dapat disimpan di dalam `calendar_settings` atau di tabel terpisah. Keputusan ini ditetapkan pada fase backend.
- **Base Automations Berbasis Event:** Rule `baseAutomations` di store dipicu langsung oleh `addBaseRecord` (record baru) dan `updateBaseRecordStage` (perubahan stage). Keduanya memfilter rule yang cocok lalu menjalankannya lewat `executeAutomationRule`.
- **Chat Approval Card dengan RBAC:** Kartu approval di Chat memanggil `canViewApproval` sebelum menampilkan detail. Pengguna yang tidak berhak melihat hanya placeholder terbatas (`Approval Request · Restricted`), sehingga judul dan isi approval tidak bocor.
- **Primitive Dialog yang Aksesibel:** `DialogTitle`, `DialogDescription`, dan `DialogClose` di `components/ui/dialog.tsx` membungkus `@base-ui/react/dialog`. Setiap dialog wajib memiliki judul dan deskripsi yang dapat dibaca screen reader, serta tombol tutup yang dapat difokus lewat keyboard.
- **Anti Double-Booking Contract:** Kontrak bentrok memiliki tiga lapis.
  1. *Frontend (`schedule.ts`):* `hasTimeOverlap(aStart, aDur, bStart, bDur)` memakai rentang setengah terbuka, sehingga event pukul 09:00 sampai 10:00 dan pukul 10:00 sampai 11:00 tidak dianggap bentrok. `getRoomConflicts(events, roomId, date, startHour, durationHours, excludeEventId?)` mengembalikan event pada ruang dan tanggal yang sama yang beririsan waktunya.
  2. *Store (`addCalendarEvent`):* Store memeriksa akses guest lebih dulu, lalu memanggil `getRoomConflicts` sebelum menyimpan event. Booking yang bentrok ditolak dan dicatat sebagai audit `ROOM_BOOKING_CONFLICT`. Upaya guest dicatat sebagai `CALENDAR_ROOM_BOOKING_BLOCKED`.
  3. *Backend (target):* Constraint `EXCLUDE USING gist` pada PostgreSQL (dengan ekstensi `btree_gist`) untuk rentang waktu per `room_id`, atau lock transaksional di layanan Rust. Prototipe web berjalan di satu store klien, sehingga pemeriksaan ini belum melindungi dua request yang masuk bersamaan.
- **UI Primitive Stack (Kalender & Tanggal):** Dasar kalender adalah `react-day-picker` (v10). `components/ui/calendar.tsx` membungkusnya sebagai shadcn `Calendar` dengan prop `compact`, `holidayByDate`, `eventDates`, `workingDays`, `dimNonWorkingDays`, dan `activeWeekDates`. `components/ui/date-picker.tsx` membungkus `Calendar` di dalam Base UI `Popover` (`@base-ui/react/popover`) dengan prop `variant` (`default` atau `cell`), `clearable`, `minDate`, `weekStartsOn`, `workingDays`, dan `holidayByDate`. Modul di `apps/web/src` tidak memakai `<input type="date">` maupun `<select>` native. Pilihan dropdown memakai primitive `Select` berbasis Base UI.

---

## 5. Deployment Topologies (*Cloud-First, Self-Host Ready*)

Arsitektur yang sama persis dapat berjalan dalam dua mode hanya lewat konfigurasi environment (single binary + `docker-compose` dijaga hijau di CI sejak W1):

| Aspek | **Mode A: Minimal / Internal / Small Self-Host** | **Mode B: Enterprise / Multi-Node Cloud SaaS** |
| :--- | :--- | :--- |
| **Compute** | 1 container **`achilles-server`** (Rust binary ~50–100 MB, idle RAM sangat rendah) | Horizontal autoscaling stateless `achilles-api` + stateful `achilles-ws/crdt` + dedicated `achilles-worker` pods (Kubernetes) |
| **Database** | 1 PostgreSQL 16 (`pgvector`, `outbox_events`) | Managed HA PostgreSQL (Primary + Read Replicas + PgBouncer) |
| **Realtime / Event Bus / Cache** | In-process Rust (`tokio::sync::broadcast` + `Notify` + `moka` cache) — **Zero Broker** *(2–3 node HA: PG `LISTEN/NOTIFY`)* | **NATS JetStream (Apache-2.0)** + **Valkey (BSD-3)** *(opsional **Centrifugo Apache-2.0** di edge WS)* |
| **Object Storage** | Local Volume atau single **SeaweedFS (Apache-2.0)** | AWS S3 / Cloudflare R2 / SeaweedFS / Enterprise S3 |
| **Search Index** | PG FTS (W5) → `Tantivy` local disk volume (W7) | Sharded `Tantivy` / Quickwit (Pure Rust S3-backed search) |
| **Email Transport *(Track E)*** | `MailTransport::LogOnly` (W1) atau AWS SES / Stalwart single-tenant | **AWS SES** (`ap-southeast-3` Jakarta / `ap-southeast-1` Singapore) + SNS/SQS + `mail-parser` |
| **Meetings Media *(W3)*** | 1 container LiveKit Apache-2.0 (atau pure-Rust `str0m` SFU) | Multi-region LiveKit Mesh / SFU cluster |
| **AI LLM *(W7)*** | Cloud API / BYOK / lokal Ollama | Multi-provider routing + Dedicated Private vLLM / Enterprise BYOK |

---

## 6. Security, Observability & Decoupled Email Blueprint (`Track E`)

### 6.1 Security Controls by Design
- **Transport & Storage (No E2EE by Design):** TLS 1.3 wajib (*in-transit*) + enkripsi *at-rest* di storage; rahasia sensitif (BYOK LLM keys, OAuth tokens, Webhook secrets) dienkripsi per-tenant dengan *envelope encryption* (AES-256-GCM). E2EE sengaja tidak diterapkan agar **Global Search**, **AI Copilot RAG**, **DLP**, dan **Audit** berfungsi penuh.
- **DLP & Dynamic Watermark (`PolicyGate` W1 no-op → `achilles-policy` W8):** Metadata kebijakan DLP (blokir download, blokir copy, tampilkan watermark) dikirim bersama payload dokumen dan ditegakkan di API (signed short-lived URL, tanpa `Content-Disposition: attachment` jika download diblokir) serta overlay UI non-removable.
- **Immutable Audit Logs (`achilles-audit` — Emisi sejak W1, SIEM Exporter di W8):** Semua aksi sensitif (login, invite, perubahan permission/membership, Space governance policy changes, akses dokumen, ekspor data, serta pelanggaran/penolakan retrieval RAG **`COPILOT_RETRIEVAL_BLOCKED`** berstatus `BLOCKED`) ditulis ke tabel *append-only* `audit_logs` sejak W1, dengan exporter SIEM (Webhook / JSONL / OpenTelemetry) ditambahkan di W8.
- **Isolasi Object Storage, Allowlist MIME, dan Keamanan Pratinjau (`achilles-blobs`):**
  - **Origin Terpisah & Tanpa Akses Publik:** Object storage selalu berjalan di origin terpisah tanpa akses bucket publik, dengan enkripsi *at-rest* (R2 AES-256-GCM, AWS S3 SSE-S3, enkripsi disk terdokumentasi untuk self-host).
  - **Allowlist MIME Dua Tahap Berbasis Sniff:** Fungsi baru `sniff::detect_file` (membiarkan `sniff::detect` 5-tipe room-media dan fixture terlindungnya tetap utuh) memverifikasi magic bytes (`%PDF-` wajib di offset 0, WAV wajib `RIFF....WAVE`, `ftyp` dengan brand `M4A ` menjadi `audio/mp4`). `sniff::detect_upload` membungkusnya dan dipakai pada single-PUT `verify_and_copy`, `BlobService::create_ready` / `create_ready_with_quota`, dan verifikasi multipart: ia membaca 16 KiB pertama (`MEDIA_PROBE_BYTES`) dan hanya menyempitkan `video/webm` menjadi `audio/webm` atau `video/mp4` menjadi `audio/mp4` bila Tracks atau `moov` yang muat utuh di dalam probe hanya berisi track audio. Tahap unggah (`PUT`, `CreateMultipartUpload`, `create_ready`, `create_ready_with_quota`) hanya menyimpan 12 tipe pratinjau aman (`image/jpeg`, `image/png`, `image/webp`, `image/gif`, `application/pdf`, `video/mp4`, `video/webm`, `audio/mp4`, `audio/webm`, `audio/mpeg`, `audio/ogg`, `audio/wav`; tidak pernah `application/zip` atau SVG) ditambah `text/plain` (inert di bawah `nosniff`) di S3 dan menetralkan semua tipe lain (termasuk HTML, XHTML, SVG, seluruh `*+xml`, JS, MHTML, Office, dan arsip) menjadi `application/octet-stream` sehingga `CopyObject` tetap salinan standar lintas SeaweedFS 3.97, R2, dan AWS S3. Tahap unduh (`issue_download`) hanya menandatangani `response-content-type` ter-allowlist bila `blobs.detected_type` cocok dengan allowlist 12 tipe pratinjau tersebut (dan cocok dengan tipe deklarasi pada rute generik `/v1/blobs/{id}/download`, atau sama dengan `detected_type` pada mode pratinjau Drive), dan jatuh ke `application/octet-stream` untuk sisanya; `Content-Disposition: inline` hanya diizinkan pada 11 tipe aman inline (gambar raster, `video/mp4`, `video/webm`, `audio/mp4`, `audio/webm`, `audio/mpeg`, `audio/ogg`, `audio/wav`, tidak pernah `application/pdf`), memaksa `application/pdf`, `text/plain`, dan tipe deklarasi palsu selalu memakai `attachment`.
  - **Header Respons & Pratinjau Aman:** Origin web (`web.Caddyfile` dan `:8443`) serta Caddy `:8444` mengirim `Referrer-Policy: no-referrer`; Caddy `:8444` juga mengirim `X-Content-Type-Options: nosniff` tanpa syarat dan `Cache-Control: private, no-store` pada `200`/`206` `GET`/`HEAD` sambil menulis ulang `response-content-disposition` dan `response-content-type` ter-allowlist secara independen untuk SeaweedFS. Presigned GET menandatangani `response-cache-control=private, no-store`, dan R2 produksi wajib memakai custom domain dengan Cloudflare Transform Rules untuk `nosniff` dan `Referrer-Policy: no-referrer`. Thumbnail unggahan divalidasi dimensi headernya (`<= 400x400 px`, `<= 256 KiB`) tanpa decode piksel penuh. Pratinjau PDF dirender ke `<canvas>` lewat `pdfjs-dist` lazy-load (`enableScripting: false`, `isEvalSupported: false`) dengan mengambil byte sebagai `attachment`. Event `permission.revoked` (aset, Space, Team) dan `share_link.revoked` langsung menghentikan penerbitan URL baru dan memicu penutupan atau cek ulang pratinjau di tab aktif.
  - **Hook Pemindaian Malware (W8):** `clamd` ditunda ke W8 karena kebutuhan RAM 1,2 sampai 1,8 GiB (hingga sekitar 3 GiB saat reload) pada VM 8 GB; `achilles-blobs` memanggil trait `BlobScanHook` (no-op di W4) baik pada single-PUT `complete` maupun verifikasi multipart agar seluruh ukuran file tercakup saat pemindai diaktifkan.
- **Pengujian Object Storage:**
  - Uji kontrak untuk setiap perilaku S3 baru (single-PUT dan multipart, panjang part bertanda tangan, `Range`, netralisasi allowlist MIME dua tahap, parameter kueri `response-content-disposition` / `response-content-type` / `response-cache-control`, GC pending/orphan/export, dan pratinjau) berjalan di CI melawan SeaweedFS 3.97; karena SeaweedFS polos di CI dan lokal mengabaikan override `response-content-*`, header respons hasil tulis ulang untuk SeaweedFS diverifikasi lewat Caddy `:8444`, sedangkan override native R2 diverifikasi terpisah.
  - Suite mock S3 aturan ketat R2 di `cargo test` `achilles-blobs` (setiap PR) menegakkan error khusus R2 (part non-akhir tak sama besar `400 InvalidArgument`, duplikat `CompleteMultipartUpload` dan `AbortMultipartUpload` `404 NoSuchUpload`, `region = "auto"`, URL presigned kedaluwarsa `403` tanpa `Access-Control-Allow-Origin`), disertai uji unit web yang membuktikan pengunggah multipart menyegarkan URL part saat `fetch` melempar `TypeError` jaringan buram.
  - Pemeriksaan header Caddy `:8444` (`deploy/local/tests/s3_content_disposition_check.sh`) memverifikasi `Content-Disposition` dan `Content-Type` hasil tulis ulang, penolakan parameter kueri berulang, `Cache-Control: private, no-store` pada `200`/`206`, `Referrer-Policy: no-referrer`, dan `X-Content-Type-Options: nosniff` untuk single-PUT dan multipart S3 mentah.
  - QA staging memeriksa unggahan besar dan streaming video di R2 setelah merge, dan smoke multipart otomatis (`deploy/staging/bin/smoke-s3-multipart.sh`) berjalan melawan R2 live dan SeaweedFS lokal; setiap perbedaan R2 versus SeaweedFS (termasuk batasan header `*.r2.cloudflarestorage.com` di staging) dicatat di `docs/staging.md` dengan uji di kedua sisi.
- **Production Backend Security Roadmap:**
  1. **PostgreSQL RLS + Rust Policy Engine Mirror:** Fungsi pure `src/lib/permissions.ts` dipetakan 1:1 ke crate `achilles-perm` (`check` / `list_objects`) dan kebijakan *Row-Level Security* Postgres (`current_setting('app.current_user_id')` & `app.current_org_id`) sebagai pertahanan lapis kedua.
  2. **Automated SCIM / HRIS Team Membership Sync (W8):** Sinkronisasi otomatis keanggotaan `Team`, `lead_id`, dan pencabutan akses Private Space saat mutasi departemen atau *offboarding* dari Okta / Entra ID / HRIS.
  3. **30-Day Trash Retention & Break-Glass Audit:** Pemulihan aset terhapus berjangka 30 hari dengan isolasi Space, ditambah alur *Break-Glass Emergency Access* untuk Super Admin ke Private Space dengan notifikasi wajib dan catatan audit tak terhapuskan.

### 6.2 Observability
- **Tracing & Metrics (Rust Native):** Menggunakan `tracing` + **OpenTelemetry (OTLP)** untuk melacak latensi end-to-end (termasuk token usage & latensi AI Copilot via konvensi OTel GenAI) dan endpoint `/metrics` (Prometheus).

### 6.3 Decoupled Email Blueprint (`Track E` — On-Hold, Aktifkan Kapan Saja)
Modul Email **tidak terikat pada nomor wave** dan sengaja di-hold sampai dibutuhkan, namun **3 hook berbiaya nyaris nol ditanam sejak Wave 1** agar aktivasi Email kapan pun tidak memerlukan refactor:

1. **3 Hook Wajib di Wave 1:**
   - **Trait `MailTransport`** di `achilles-core` (Wave 1 memakai implementasi `LogOnly` untuk tautan invite/reset password admin).
   - **Tabel `user_emails` terpisah** di `achilles-auth` dengan `UNIQUE (email_normalized)` penuh dan `verified_at TIMESTAMPTZ NULL`.
   - **Tabel `blobs` S3 bersama** di `achilles-blobs` (`sha256`, `size`, `content_type`, `org_id`) — dipakai attachment Chat di W1, langsung dipakai menyimpan raw `.eml` dan lampiran Email saat Track E aktif.
2. **Tahap A — Email Transaksional & Verifikasi (Aktifkan kapan saja saat membuka *open signup*):**
   - Ganti `MailTransport` dari `LogOnly` ke **`AwsSes`** (region **Jakarta `ap-southeast-3`** atau **Singapore `ap-southeast-1`**).
   - Ubah config `auth.email_verification = required` (nol migrasi skema; user lama dengan `verified_at IS NULL` diminta verifikasi saat login berikutnya, baru `auth.signup_mode = open` diizinkan).
3. **Tahap B — Full Custom-Domain Mail (`achilles-mail`):**
   - **Default Cloud (Recommended — AWS SES):** Terverifikasi resmi mendukung *Email Receiving* di **Jakarta (`ap-southeast-3`)** dan **Singapore (`ap-southeast-1`)**.
     - *Outbound:* `aws-sdk-sesv2` + Easy DKIM + SNS → SQS untuk *bounce/complaint suppression* otomatis.
     - *Inbound:* SES Receipt Rule → simpan raw `.eml` ke S3 (`blobs`) → SNS → SQS (retry + DLQ) → Rust worker memakai crate **`mail-parser`** (MIT/Apache-2.0, oleh pembuat Stalwart) → simpan metadata/thread ke PostgreSQL. Bebas AGPL dan bebas operasional reputasi IP/port 25.
   - **Opsi Tambahan Sesuai Lingkungan Klien:**
     - **BYOC (Gmail API / Workspace / IMAP OAuth):** Relevan untuk organisasi di **GCP** (GCP tidak menyediakan layanan native setara SES dan memblokir outbound port 25; aplikasi *Internal* Google Workspace di self-host menghindari audit CASA tahunan).
     - **On-Premise Self-Host (`Stalwart`):** Sidecar tunggal Rust dengan dukungan JMAP penuh untuk deployment single-tenant *(catatan lisensi: Community Edition berlisensi AGPL-3.0; Multi-Tenancy & SCIM v2 membutuhkan lisensi Enterprise komersial)*.
4. **Open Registry Integration:** `EventBus`, `achilles-search`, `achilles-tasks`, dan `achilles-ai` menggunakan registry terbuka (`SourceKind::Message | Doc | Sheet | Base | Meeting | Email` + `mailbox_grants`), sehingga saat Track E aktif, Global Search, My Tasks, dan AI Copilot otomatis mencakup Email tanpa mengubah arsitektur inti.

---

## 7. Key Architecture Decision Records (ADR Summary)

| ID | Keputusan | Alasan Utama | Trade-off |
| :--- | :--- | :--- | :--- |
| **ADR-001** | **Rust Modular Monolith** (bukan microservices sejak awal) | Sangat ringan (RAM kecil), mudah di-deploy untuk internal & self-host, zero network overhead antar modul, tapi tetap bisa dipecah per crate nanti. | Perlu disiplin batas crate (tidak boleh bypass domain trait / cross-table SQL). |
| **ADR-002** | **PostgreSQL + `pgvector` + `SearchBackend` (`PG FTS` → `Tantivy`)** | W5 jalan tanpa infra search tambahan; W7 naik ke `Tantivy` + `pgvector` tanpa Elasticsearch/Qdrant terpisah dan tanpa duplikasi pipeline indexing. | Untuk skala sangat masif (>100M chunk), `SearchBackend` tetap dapat dipindah ke Quickwit/Qdrant. |
| **ADR-003** | **Custom ReBAC Permission Engine (`achilles-perm`) dengan Interface Final di W1** | Satu sumber kebenaran ACL (`check` / `list_objects`) untuk seluruh modul & AI RAG tanpa sidecar eksternal; evaluator flat di W1 → hierarkis di W4 tanpa ubah caller. | Membutuhkan contract test & property testing ketat agar tidak ada bypass SQL JOIN maupun bug rekursi. |
| **ADR-004** | **`IronCalc` (Rust + WASM)** untuk Sheets (*W4*) | 100% native Rust, lisensi MIT/Apache-2.0, formula & `.xlsx` identik di browser (WASM) dan server (Rust). | Perlu membangun UI Canvas Grid React sendiri (namun memberi kontrol UX & performa penuh). |
| **ADR-005** | **Forms di atas Base (`achilles-base`) + Unified Automation & Approvals (`achilles-flow`) di W6** | Nol duplikasi penyimpanan dan nol duplikasi engine workflow; `achilles-tasks` dipisah sejak W5 sehingga satu crate hanya dimiliki satu wave. | Skema `achilles-base` dan kontrak `CardHandler` (W2) harus solid sebelum W6. |
| **ADR-006** | **Trait `MediaPlane` untuk Meetings (W3, Decoupled)** | Mengisolasi kompleksitas WebRTC SFU agar tidak menahan Core Spine (mulai cepat dengan LiveKit Apache-2.0 atau pure-Rust `str0m`), sementara AI Minutes mengonsumsi `meeting.recording_ready` di W7. | Menambah 1 layer abstraksi tipis di `achilles-meetings`. |
| **ADR-007** | **Custom Rust Chat Engine (Axum WS + Postgres `seq/resync`, Clean-Room ATM, No E2EE)** | Menghindari konflik lisensi AGPL/GPL & dual RBAC server chat pihak ketiga; `seq` monotonik + post-commit outbox menjamin reliabilitas; tanpa E2EE agar Search, AI RAG, DLP, dan Audit berfungsi penuh. | Fitur chat canggih (threads, reactions, cards) dibangun bertahap W1 → W2 menggunakan skema yang sudah disiapkan sejak W1. |
| **ADR-008** | **Permissive-Only Infra Defaults (NATS / Valkey / SeaweedFS, tanpa Redis / MinIO)** | Menghindari risiko lisensi komersial/AGPL (Redis RSALv2/SSPL, MinIO AGPL) baik untuk SaaS maupun Self-Host Enterprise. | Tim ops perlu membiasakan konfigurasi NATS & SeaweedFS/S3 untuk klaster multi-node. |
| **ADR-009** | **Decoupled Email (`Track E` On-Hold) dengan 3 Hook W1 + AWS SES (Jakarta/SG) Default** | Tim bisa langsung merilis Login (`invite_only`) + Contacts + Chat di W1 tanpa beban operasional SMTP/port 25, namun aktivasi Email kapan saja berjalan dengan nol refactor. | Mode *open self-signup* ditahan sampai Track E Tahap A (`email_verification = required`) dinyalakan. |
| **ADR-010** | **8 Core Waves + 2 Independent Tracks + Per-Wave Guest Release Gate** | Mencegah tumpang tindih kepemilikan crate, menghilangkan *forward dependency*, dan memungkinkan Email/Office dikerjakan paralel atau di-hold tanpa menahan rilis inti. Meetings semula Track M dan menjadi W3 di v1.7 karena Calendar bergantung padanya. | Membutuhkan disiplin kontrak trait (`PermissionService`, `PolicyGate`, `EventBus`, dan registry traits) sejak W1. |
