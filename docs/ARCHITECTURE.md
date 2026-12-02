# System Architecture & Monorepo Blueprint — Achilles

| Metadata | Detail |
| :--- | :--- |
| **Product** | **Achilles** (All-in-One AI-Native Workspace Suite) |
| **Document Status** | Draft v1.5 (Aligned with `REQUIREMENTS.md` v1.5, First-Class AI Agents & Enterprise Sub-View RBAC Engine) |
| **Architecture Style** | **Rust Modular Monolith** (Single-Binary Ready → Microservice Splittable) + **Modular React SPA** |
| **Core Tech Stack** | **Frontend:** Vite, React, TypeScript, WASM (`IronCalc`) · **Backend:** Rust (`Axum`, `Tokio`, `SQLx`, `yrs`, `Tantivy`, `Rig`) · **Data:** PostgreSQL (`pgvector`), S3-Compatible Storage |
| **Deployment Target** | *Cloud-First, Self-Host Ready* (1-Node Minimal hingga Multi-Node Enterprise Cluster) |

---

## 1. Architectural Principles

1. **Enteng by Default (*Low Footprint*):** Tidak ada runtime JVM, Python server terpisah, Elasticsearch, atau LibreOffice sidecar di *core path*. Satu server internal/UMKM cukup menjalankan **1 binary Rust + PostgreSQL + Object Storage** (opsional + Media SFU untuk Meetings).
2. **Modular Monolith dengan Batas Domain Tegas:** Setiap modul bisnis (Message, Calendar, Meetings, Workspace, Base, Tasks, Approvals, AI) adalah *Rust crate* terpisah di dalam Cargo Workspace. Komunikasi antar-modul wajib melewati *trait / domain service* atau *internal event bus*, **tidak boleh query lintas tabel modul secara langsung** — sehingga modul berat (misal `achilles-ai` atau `achilles-crdt`) dapat dipecah menjadi proses/deployment terpisah kapan saja tanpa refactor besar.
3. **Single Source of Truth untuk Identitas & Hak Akses:** Seluruh modul (termasuk Search dan AI Copilot RAG) memakai **Centralized Permission Engine (ReBAC)** dan **Contacts/Org Chart** yang sama.
4. **Clean-Room & Permissive Only:** Hanya menggunakan crate Rust & library Frontend berlisensi permisif (**MIT / Apache-2.0**); arsitektur meniru pola terbaik (ATM) namun implementasi bersih di Rust + React.
5. **Cloud-First, Self-Host Ready:** Seluruh infrastruktur eksternal (Storage, PubSub/Queue, LLM Provider, Media Plane, Auth IdP) dibungkus di belakang *Rust Trait* agar mudah diganti antara mode single-node, SaaS cloud, dan On-Premise Enterprise.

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
        AuthPerm["Identity (SSO/JWT) + Centralized ReBAC Permission Engine"]
        Domain["Domain Crates: Contacts · Message · Calendar · Drive/Wiki · Base/Forms · Tasks/Approvals"]
        CRDT["CRDT Sync Engine (yrs)"]
        Search["Full-Text Search Engine (Tantivy)"]
        AI["AI Copilot Orchestrator & RAG (Rig)"]
        Jobs["Background Workers & Automation Runner"]
        EventBus["Event Bus Trait (In-Process Broadcast / Redis / NATS)"]
    end

    subgraph Data["Data & Infra Layer"]
        PG[("PostgreSQL 16+ (Core Data + Base Dynamic Tables + pgvector)")]
        S3[("Object Storage (Local FS / MinIO / RustFS / S3 / R2)")]
        Redis[("Redis / NATS (Optional: Multi-Node Cluster)")]
        Media["Meetings Media Plane (LiveKit Apache-2.0 / Pure-Rust str0m SFU)"]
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
    CRDT <--> S3
    Domain <--> S3
    Search <--> S3
    AI <--> PG
    AI <--> Search
    AI <--> LLM
    Domain <-->|"Control/Token/Webhook"| Media
    EventBus -.->|"Multi-node mode"| Redis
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
│   ├── achilles-server/            # Main executable binary (wires Axum router, WS, workers)
│   ├── achilles-core/              # Config, Errors, Tenant Context, Traits (Storage, Bus, Media, LLM)
│   ├── achilles-db/                # PostgreSQL pool, migrations, shared query helpers
│   ├── achilles-auth/              # Password/Passkey/MFA, JWT/Session, SAML/OIDC SSO, SCIM
│   ├── achilles-perm/              # Centralized ReBAC/RBAC Permission Engine (Zanzibar-inspired)
│   ├── achilles-contacts/          # Org Chart, Departments, User Groups, External Contacts
│   ├── achilles-realtime/          # Unified WebSocket Gateway, Presence, PubSub Fan-out
│   ├── achilles-message/           # DM, Channels, Threads, Rich Cards, Urgent/Buzz, Bots/Webhooks
│   ├── achilles-calendar/          # Personal/Team/Room Calendars, Free/Busy, Recurrence (RRULE)
│   ├── achilles-meetings/          # Room Signaling, MediaPlane trait, Recording & Transcript hooks
│   ├── achilles-workspace/         # Drive, Folders, Shared Drives, Wiki Tree, Versioning, Guest Links
│   ├── achilles-crdt/              # Y-Rust (yrs) real-time collaboration & snapshot compaction
│   ├── achilles-office/            # Docs helpers, IronCalc Sheets backend, .docx/.xlsx/.pptx I/O
│   ├── achilles-base/              # Unified Engine for Multi-Table Relational Base, Forms, Schema & Rollups
│   ├── achilles-base-apps/         # Built-in App Studio Runtime, Prompt/Manual Schema & Published App Routing
│   ├── achilles-workflow/          # Agile Sprint/Issue Engine, My Tasks Aggregator, Approvals & Automation
│   ├── achilles-search/            # Tantivy Full-Text Indexer + Query Engine (ACL-aware)
│   ├── achilles-ai/                # Rig LLM Orchestrator, Permission-Aware RAG, AI Fields, Minutes
│   └── achilles-audit/             # Immutable Audit Logs, DLP Policy Evaluator, SIEM Exporter
│
└── infra/
    ├── docker/                     # Minimal single-node Compose & Multi-node production Compose
    └── helm/                       # Kubernetes Helm Chart (Enterprise / Self-Hosted)
```

---

## 4. Deep-Dive: Core Subsystems & Engines

### 4.1 Multi-Tenant Isolation, 3-Pillar Model & Opt-In Project Scope (`achilles-auth`, `achilles-core`)
- **Explicit Tenant Boundary:** Setiap request terautentikasi menghasilkan `RequestContext { user_id, org_id, org_role, team_ids[], is_guest, session_id }`.
- **3-Pillar Domain Model (Max 3 Flat Layers) + Opt-In Project Scope:**
  1. **Organization (`org_id`):** Batas isolasi tenant tingkat atas dengan kolom `org_id UUID NOT NULL`, **PostgreSQL Row-Level Security (RLS)** (`app.current_org_id`) sebagai *safety net* lapis kedua, serta kebijakan tingkat organisasi seperti **`SpaceCreationPolicy`** (`admins_only | admins_and_leads | all_members`).
  2. **Teams (`teams`):** Grup manusia & RBAC (`@handle`, `lead_id`, `member_ids[]`, `default_space_id?`) untuk routing Approvals, ownership Space, dan optional `owner_team_id` pada Projects. **Non-Admin Team Lead Self-Service:** Team Lead (`org_role = 'member'`) dapat mengelola anggota Tim mereka (`Contacts → Teams`) dan Space milik Tim mereka tanpa memperoleh akses ke **Enterprise Admin Console**, sementara perubahan `@handle`, penggantian `lead_id`, atau pembuatan/penghapusan Tim tetap dikunci khusus **Org Admin (`owner | admin`)**.
  3. **Workspace Spaces (`workspace_spaces`):** Kontainer konten datar (`visibility: 'company' | 'team' | 'private'`, `default_access: 'view' | 'edit'`, `team_id?`, `manager_ids[]`, `member_ids[]`) yang mengelompokkan aset (`workspace_assets.space_id`) tanpa *nested sub-spaces* berlebih. **Private Spaces** membatasi visibilitas hanya pada `manager_ids[]` dan `member_ids[]` (strict ABAC/membership isolation). Aset di dalam Space bersifat umum/unlinked secara bawaan dan dapat ditautkan secara opsional ke proyek.
  4. **Opt-In Project Scope (`task_projects` / `Project` & `project_assets`):**
     - `TaskProject` / `Project` menyimpan `visibility: 'company' | 'team' | 'private'`, optional `owner_team_id?`, optional `default_space_id?`, `description` / `instructions?` (konteks Copilot level proyek), serta `status: 'active' | 'archived'`.
     - **Many-to-Many Asset Linking (`WorkspaceAsset.projectIds[]`):** Satu aset Workspace dapat ditautkan ke nol, satu, atau banyak Project melalui dialog **`Link to Project...`**, sehingga struktur penyimpanan Space tetap bersih sementara proyek dapat mengumpulkan artefak lintas Space.
     - **Global `activeProjectScope` & RBAC-Safe Navigation Snapshots:** `TopBar` mengatur `activeProjectScope` (`null` = *All Projects* vs `projectId`) yang memfilter **Home**, **Workspace**, **Tasks**, **Copilot (`⌘J`)**, dan **Global Search (`⌘K`)** secara sinkron. Baik `restoreSnapshot` (Back/Forward History `Alt+←`/`Alt+→`) maupun `switchCurrentUser` melakukan sanitasi otomatis terhadap `activeModule`, `selectedSpaceId`, `driveSection`, `activeAssetId`, `activeProjectScope`, `activeProjectId`, `activeChannelId`, `activeEmailId`, `activeMeetingId`, `selectedApprovalId`, `activeCopilotSessionId`, `activeAgentId`, `activeAgentsView`, `activeAgentDetailTab`, dan `contactsTab` agar perubahan persona atau traversal history tidak pernah menyisakan state tanpa izin.
- **Guest Access Model (`org_role = 'guest'`):** User eksternal tanpa keanggotaan penuh organisasi memakai identitas Guest terisolasi atau *signed scoped token* yang dibatasi oleh `getCollaboratorIdsForGuest` dan kontrak izin per modul.

---

### 4.2 Centralized Hybrid RBAC + ABAC / ReBAC Permission Engine (`achilles-perm` & `src/lib/permissions.ts`)
Ini adalah tulang punggung keamanan **Achilles** (meniru pola Google Zanzibar / OpenFGA dalam Rust + PostgreSQL, dan dicerminkan 1:1 oleh fungsi pure TypeScript `apps/web/src/lib/permissions.ts` untuk validasi client/prototype).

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
     - `canAiRetrieveAsset(user, asset, spaces, teams, aiExcludedFolders)` → gerbang tunggal RAG & Search: wajib lolos `canViewAsset` dan bebas dari flag `asset.aiExcluded` maupun folder `aiExcluded`.
  3. **Projects & Triage:**
     - `canViewProject(user, project, teams)` → `company` (non-guest), `private` (`leadId` atau `memberIds` — tanpa bypass Admin non-member), `team` (Org Admin, `leadId`, `memberIds`, atau anggota `ownerTeamId`).
     - `canManageProject(user, project, teams)` → `leadId`, Org Admin (untuk `private`, tetap wajib terdaftar di `memberIds`), atau Team Lead `ownerTeamId`.
     - `canTriageProject(user, project, teams)` → Org Admin, Project Lead, atau Team Lead `ownerTeamId`.
  4. **Chat, Mail, Calendar, Meetings & Approvals:**
     - `canViewChannel(user, channel)` & `getChannelUnreadCount(channel, userId)` → percakapan Lark-style bersifat *membership-only* (`channel.memberIds.includes(user.id)`) dengan unread tracking per pengguna di `channel.unreadByUser[userId]`.
     - `canViewEmail(user, email)` → mengecek `email.ownerId === user.id` (atau kecocokan alamat email primer bila `ownerId` belum ditetapkan).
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
- **Model Tuple Sederhana di PostgreSQL:**
  ```text
  (org_id, object_type, object_id, relation, subject_type, subject_id)
  Contoh:
  - (org1, space, sp_product, editor, team, team_eng)
  - (org1, doc, d_99, parent, space, sp_product)
  - (org1, team, team_eng, member, user, u_42)
  → Evaluasi: apakah u_42 punya akses `viewer` pada doc d_99? → TRUE (via recursive CTE + in-memory LRU cache)
  ```
- **Caching & Invalidation:** Cache keputusan permission berbasis TTL pendek + invalidasi instan lewat `EventBus` setiap kali ada perubahan role/sharing/membership.
- **Peran untuk Search & AI RAG:** Menyediakan fungsi `list_accessible_scopes(user_id, org_id)` dan `filter_authorized_objects(user_id, object_ids[])` agar `Tantivy` dan `pgvector` **tidak pernah mengembalikan dokumen tanpa izin**.

---

### 4.3 Unified Real-Time Gateway & Event Bus (`achilles-realtime`)
Satu koneksi WebSocket per tab browser (**multiplexed channel**) agar hemat resource baik di browser maupun di server Rust:

- **Topik di dalam 1 koneksi WSS:**
  - `chat:{channel_id}` → pesan baru, edit, reaction, typing indicator, dan per-user read/unread cursor (`unreadByUser[user_id]` — membaca/mengirim di satu akun hanya memperbarui cursor pengguna tersebut, tidak mengosongkan counter unread anggota lain).
  - `presence:{org_id}` → status online / in-meeting / OOO.
  - `notify:{user_id}` → notifikasi inbox ber-`recipientId` eksplisit (fail-closed per user), mention, approval card, task update.
  - `crdt:{asset_id}` → binary frame Yjs/`yrs` untuk Docs, Slides, dan metadata Base.
  - `base:{table_id}` → delta update baris/view Base secara real-time.
- **Pluggable Event Bus (`EventBus` Trait):**
  - **Single-Node Mode (Default Self-Host / Dev):** Menggunakan `tokio::sync::broadcast` di dalam memori Rust (zero Redis, latensi mikrodetik).
  - **Cluster Mode (Multi-Node Enterprise):** Menggunakan **Redis PubSub / NATS** untuk menyinkronkan event antar instance Rust.

---

### 4.4 Real-Time CRDT Collaboration (`achilles-crdt`)
- Menggunakan **`yrs`** (implementasi Rust resmi dari protokol Yjs) di server dan **`Yjs`** di React.
- **Alur Penyimpanan Efisien:**
  1. Setiap perubahan karakter dikirim sebagai *binary delta update* ke `achilles-crdt`, di-broadcast ke kolaborator lain (`< 50ms`), dan di-append ke tabel `crdt_updates` (append-only, super cepat).
  2. Saat jumlah delta mencapai ambang tertentu (atau setelah idle 30 detik), *background worker* melakukan **Compaction** → menggabungkan delta menjadi 1 `snapshot` terkompresi (zstd), menyimpannya ke Object Storage/Postgres, dan memicu event `AssetContentUpdated` untuk memperbarui indeks **Tantivy Search** dan **AI RAG embeddings**.
  3. *Version History* tercipta secara alami dari *periodic named snapshots*.

---

### 4.5 Unified Base, App Studio, Forms & Agile Workflow Engine (`achilles-base`, `achilles-base-apps`, `achilles-workflow`)
Sesuai keputusan PRD (**Pisah di UI, Satu di Engine**):

- **Relational Multi-Table Engine (`achilles-base`):**
  Pendekatan **Hybrid Typed-Metadata + Indexed JSONB** (lebih aman & ringan dari `ALTER TABLE` liar untuk multi-tenant, tapi jauh lebih cepat dari EAV murni):
  - `bases` → `base_tables` (multi-tabel per Base, misal `accounts`, `initiatives`, `milestones`) → `base_fields` (definisi tipe kolom `PK`, `FK`, `Text`, `Select`, `Currency`, `Person`, `Date`, `Rollup`, `AI Field`, formula AST) → `base_views` (konfigurasi Table/Board/Dashboard/Schema/Apps/Gantt/Calendar/Form).
  - `base_records` menyimpan `data JSONB` dengan **GIN index** + kolom *generated/indexed* untuk field yang sering di-filter/sort, serta tabel relasi khusus `base_record_links` dan index Foreign Key (`account_id`, `record_id`) untuk *1:N Relation / Lookup / Rollup* (count & sum agregasi lintas tabel) berkecepatan tinggi.
  - **Schema ER Introspection:** Endpoint metadata mengekspor graf relasi (`tables`, `fields`, `foreign_keys`, `rollups`) untuk merender **Visual Schema ER Diagram** dan validasi integritas di runtime.
  - *(Opsional Optimasi Skala Besar Wave 3+):* Tabel dengan >100.000 baris bisa dipromosikan otomatis ke partisi PostgreSQL khusus.
- **Built-in App Studio Runtime (`achilles-base-apps`):**
  - Menyimpan definisi aplikasi di tabel `base_apps` (`id`, `org_id`, `base_id`, `name`, `layout`, `source_tables[]`, `widgets_json`, `prompt_history[]`, `share_slug`, `published`).
  - **AI Prompt & Manual Compiler:** Request *Prompt AI* (`achilles-ai` via `Rig`) atau perubahan *Manual Builder* menghasilkan/memperbarui skema deklaratif aplikasi (*Client Portal*, *Delivery Pipeline*, *KPI Tracker*, *Intake Hub*) beserta preview kode TypeScript/React berbasis **`@achilles/base-sdk`** (`useBaseTable`, `createRecord`, `updateRecord`).
  - **Sandboxed Artifact Canvas & ReBAC CRUD API:** Seluruh operasi baca/tulis dari **Live App** melewati REST/WebSocket endpoint `achilles-base-apps` yang diverifikasi langsung oleh **`achilles-perm` (ReBAC)** sehingga aplikasi tidak pernah membocorkan baris/kolom di luar hak akses user.
  - **Published App Routing:** Aplikasi berstatus `published = true` dapat diakses melalui rute `/apps/:slug` (internal org atau scoped guest token sesuai kebijakan Admin).
- **Forms:** Saat user membuat Form baru (`+ New Form`), sistem otomatis membuat 1 `form_definition` (layout halaman, *branching logic*, branding, mode anonim/kuis) yang terikat 1:1 dengan 1 `base_table`. Setiap respons form langsung menjadi baris di `base_records`.
- **Approvals:** Sebuah `approval_template` mengikat 1 `form_definition` + 1 `approval_flow_graph` (node: *Direct Manager dari Contacts, Role/User spesifik, Parallel, Conditional Branch*) + 1 `base_table` arsip. Saat diajukan, `achilles-workflow` membuat *state machine instance*, mengirim **Interactive Approval Card** ke **Message**, dan mencatat keputusan ke `base_records` + `audit_logs`.
- **Agile Sprint/Issue Engine, Triage Flow & My Tasks (`achilles-workflow`):**
  - **My Tasks Aggregator & UTC-Safe Date Engine:** Tabel `tasks` bertindak sebagai *Unified Action Hub* lintas modul (`source_type`: `personal | message | meeting_action | doc_checkbox | mail | base_record`, `source_id`) dengan *two-way sync* ke `base_records` melalui `EventBus`. Tanggal jatuh tempo dinormalisasi dalam format ISO `YYYY-MM-DD` tanpa pergeseran timezone (`Today / Upcoming / Overdue / Completed`).
  - **Issue Triage & Provenance Audit Trail:** Mendukung status `triage` (termasuk *General Triage Auto-route* serta intake dari **Chat** & **Mail**), status `declined`, view **Reported by Me**, serta `activity_log` dan *provenance* yang merekam pelapor, sumber asal, dan keputusan Accept/Decline.
  - **Jira-Level Agile Projects (`task_projects`):** Mendukung `owner_team_id?` (kepemilikan opsional oleh satu `Team`, tetap lintas-fungsi untuk assignee), prefix key (`WEB`, `Q4L`, `ONB` + counter sequence untuk `issue_key` unik), `task_sprints` (`active | planned | completed`, *Sprint Goal*, rentang tanggal), hierarki `issue_type` (`epic | story | task | bug` dengan `epic_id`, `start_date`, `due_date` untuk **Multi-Month Segmented Epic Timeline**), `story_points`, `labels[]`, `task_subtasks`, `task_dependencies` (`blocked_by_key`), dan `task_comments`.

---

### 4.6 Office Engines (`achilles-office` + Frontend Modules)
1. **Docs:**
   - **Frontend:** Custom Block Editor di atas **Tiptap Core / ProseMirror (MIT)** + `Yjs`. Node kustom untuk *Slash Menu*, *Callout*, *Mermaid*, *Checklist (sync ke My Tasks)*, dan *Live Embed* (Base View / Sheets Chart).
   - **Backend (Rust):** `yrs` sync, komentar terikat *relative position* Yjs (tidak bergeser saat teks diedit), serta konversi `.docx` / Markdown / PDF di Rust.
2. **Sheets (`IronCalc` Pure Rust + WASM):**
   - **Frontend:** Custom **HTML5 Canvas Grid** (virtualized untuk ratusan ribu sel tanpa lag DOM) berkomunikasi dengan **`IronCalc` yang dikompilasi ke WebAssembly (WASM)** di dalam **Web Worker** — sehingga recalculation formula berjalan lokal secepat native tanpa memblokir UI thread.
   - **Backend (Rust):** Menjalankan crate **`IronCalc`** yang sama untuk validasi server-side, kolaborasi *cell delta sync*, *import/export `.xlsx`*, dan pembacaan data oleh **AI Copilot** (sehingga hasil formula di frontend & backend 100% identik!).
3. **Slides:**
   - **Frontend:** Scene-graph slide berbasis JSON + `Yjs` dirender di Canvas/SVG (mendukung snap/alignment, master slide, presenter mode, dan *live widget* chart dari Sheets/Base).
   - **Backend (Rust):** Penyimpanan aset media, ekspor ke `.pptx` (OOXML zip generator di Rust) dan PDF.

---

### 4.7 Meetings & Media Plane (`achilles-meetings`)
WebRTC SFU adalah bagian paling sensitif terhadap jaringan (NAT/TURN, simulcast, packet loss). Untuk menjaga Rust core tetap bersih, interaksi media dibungkus dalam trait `MediaPlane`:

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

- **Implementasi Opsi A (Pragmatis Cepat — Rekomendasi Wave 1):** Adapter ke **LiveKit Server (Apache-2.0)** khusus untuk *media routing (SFU)* dan *recording (`egress`)*. Seluruh auth, akses wajib akun, lobi, kalender, rekaman, dan **AI Live Transcript/Minutes** tetap dikuasai penuh oleh **Rust**.
- **Implementasi Opsi B (Pure-Rust R&D):** Adapter ke SFU internal Rust berbasis **`str0m` (MIT/Apache-2.0)** jika di fase lanjut ingin *100% single-language stack*.
- **Pipeline AI Minutes:** Audio stream per peserta (sudah membawa `user_id` untuk *speaker diarization* akurat) → STT Provider (Whisper lokal / Cloud STT via trait) → teks transkrip tersimpan real-time → saat rapat selesai, `achilles-ai` merangkum **Keputusan & Action Items** dan membuat dokumen Minutes otomatis.

---

### 4.8 Search & Permission-Aware AI Copilot (`achilles-search`, `achilles-ai`)

```mermaid
flowchart LR
    Q["User Prompt / Search Query"] --> Auth["1. Resolve User Scopes (achilles-perm)"]
    Auth --> Hybrid["2. Hybrid Retrieval (Org + Allowed Scopes Only)"]
    subgraph Retrieval
        Tantivy["Tantivy Full-Text (BM25)"]
        Vec["PostgreSQL pgvector (Semantic)"]
    end
    Hybrid --> Tantivy
    Hybrid --> Vec
    Tantivy --> RRF["3. Reciprocal Rank Fusion + Strict ACL Double-Check"]
    Vec --> RRF
    RRF --> Guard["4. Exclude 'AI-Excluded' / DLP Confidential Items"]
    Guard --> Rig["5. Rig Rust LLM Orchestrator (Cloud / BYOK / Private LLM)"]
    Rig --> Out["6. Streaming Answer + Clickable Citations + Action Proposal (HITL)"]
```

- **Indexing Pipeline (Event-Driven):** Setiap perubahan pada Message, Docs, Sheets summary, Base records, atau Meeting Transcripts mengirim event ke `achilles-search` & `achilles-ai` (kecuali resource atau foldernya bertanda `ai_excluded = true`). Teks dipecah (*chunking*), diindeks ke **Tantivy**, dan *embedding*-nya disimpan ke **PostgreSQL `pgvector`** bersama metadata `(org_id, object_type, object_id, scope_id)`.
- **Zero-Leak Security Guarantee (`canAiRetrieveAsset` & `filterCitations`):**
  1. **Pre-filter:** Query Tantivy & `pgvector` hanya mencari pada `org_id` yang sama, `space_id` yang diizinkan user (`canViewSpace`), kepemilikan pribadi (`My Drive` tanpa bypass Admin), serta aset/folder yang tidak bertanda `ai_excluded`. Bila **Opt-In Project Scope** aktif (`activeProjectScope`), retrieval memfilter aset (`projectIds`) dan task (`projectId`) sesuai proyek aktif.
  2. **Post-filter Verification & Zero-Leak Refusal:** Sebelum potongan teks (*chunk*) masuk ke prompt LLM, `achilles-perm` memverifikasi ulang hak akses objek secara real-time. Jika prompt menyasar dokumen yang ditolak oleh `canAiRetrieveAsset` (karena Private Space, Team Space lain, `My Drive` pengguna lain, atau `ai_excluded`), sistem **menolak tanpa membocorkan judul, angka anggaran, ataupun sitasi**, dan langsung mencatat event audit **`COPILOT_RETRIEVAL_BLOCKED`** (`outcome: BLOCKED`).
  3. **Cross-Module Citation Filter (`filterCitations`):** Sebelum respons Copilot dirender ke UI, setiap kandidat `CopilotCitation` divalidasi ulang per modul:
     - `workspace` → cek `canAiRetrieveAsset` + kecocokan `scopedProject` (`asset.projectIds`)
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

Arsitektur yang sama persis dapat berjalan dalam dua mode hanya lewat konfigurasi environment:

| Aspek | **Mode A: Minimal / Internal / Small Self-Host** | **Mode B: Enterprise / Multi-Node Cloud SaaS** |
| :--- | :--- | :--- |
| **Compute** | 1 container **`achilles-server`** (Rust binary ~50–100 MB, idle RAM sangat rendah) | Horizontal autoscaling stateless `achilles-api` + stateful `achilles-ws/crdt` + dedicated `achilles-worker` pods (Kubernetes) |
| **Database** | 1 PostgreSQL 16 (`pgvector`) | Managed HA PostgreSQL (Primary + Read Replicas + PgBouncer) |
| **Event Bus / Cache** | In-process Rust (`tokio::broadcast` + `moka` cache) — **Zero Redis** | Redis Cluster / NATS JetStream |
| **Object Storage** | Local Volume atau single MinIO/RustFS | S3 / Cloudflare R2 / Enterprise S3 |
| **Search Index** | `Tantivy` local disk volume (auto-synced) | Sharded `Tantivy` / Quickwit (Pure Rust S3-backed search) |
| **Meetings Media** | 1 container LiveKit (atau pure-Rust SFU) | Multi-region LiveKit Mesh / SFU cluster |
| **AI LLM** | Cloud API / BYOK / lokal Ollama | Multi-provider routing + Dedicated Private vLLM / Enterprise BYOK |

---

## 6. Security, Observability & Future Email Hooks

### 6.1 Security Controls by Design
- **Transport & Storage:** TLS 1.3 wajib; enkripsi *at-rest* di storage; rahasia sensitif (BYOK LLM keys, OAuth tokens, Webhook secrets) dienkripsi per-tenant dengan *envelope encryption* (AES-256-GCM).
- **DLP & Dynamic Watermark:** Metadata kebijakan DLP (blokir download, blokir copy, tampilkan watermark) dikirim bersama payload dokumen dan ditegakkan di API (signed short-lived URL, tanpa `Content-Disposition: attachment` jika download diblokir) serta overlay UI non-removable.
- **Immutable Audit Logs (`achilles-audit`):** Semua aksi sensitif (login, perubahan permission/membership, Space governance policy changes, akses dokumen, ekspor data, serta pelanggaran/penolakan retrieval RAG **`COPILOT_RETRIEVAL_BLOCKED`** berstatus `BLOCKED`) ditulis ke tabel *append-only* `audit_logs` dengan opsi stream keluar ke SIEM (Webhook / JSONL / OpenTelemetry).
- **Production Backend Security Roadmap:**
  1. **PostgreSQL RLS + Rust Policy Engine Mirror:** Fungsi pure `src/lib/permissions.ts` dipetakan 1:1 ke crate `achilles-perm` dan kebijakan *Row-Level Security* Postgres (`current_setting('app.current_user_id')` & `app.current_org_id`) agar otorisasi tetap terjaga hingga lapisan SQL.
  2. **Automated SCIM / HRIS Team Membership Sync:** Sinkronisasi otomatis keanggotaan `Team`, `lead_id`, dan pencabutan akses Private Space saat mutasi departemen atau *offboarding* dari Okta / Entra ID / HRIS.
  3. **30-Day Trash Retention & Break-Glass Audit:** Pemulihan aset terhapus berjangka 30 hari dengan isolasi Space, ditambah alur *Break-Glass Emergency Access* untuk Super Admin ke Private Space dengan notifikasi wajib dan catatan audit tak terhapuskan.

### 6.2 Observability
- **Tracing & Metrics (Rust Native):** Menggunakan `tracing` + **OpenTelemetry (OTLP)** untuk melacak latensi end-to-end (termasuk token usage & latensi AI Copilot via konvensi OTel GenAI) dan endpoint `/metrics` (Prometheus).

### 6.3 Low-Cost Hooks untuk Modul Email (Wave 5)
- Identitas user & kontak eksternal di `achilles-contacts` sudah menyimpan `primary_email` dan `email_aliases`.
- `EventBus`, `achilles-search`, dan `achilles-ai` menggunakan enum/registry sumber data yang terbuka (`SourceKind::Message | Doc | Sheet | Base | Meeting | Email`), sehingga saat integrasi IMAP/OAuth atau mail engine Rust (ATM pola **Stalwart**) ditambahkan di Wave 5, **Global Search**, **My Tasks**, dan **AI Copilot** langsung mendukung Email tanpa mengubah arsitektur inti.

---

## 7. Key Architecture Decision Records (ADR Summary)

| ID | Keputusan | Alasan Utama | Trade-off |
| :--- | :--- | :--- | :--- |
| **ADR-001** | **Rust Modular Monolith** (bukan microservices sejak awal) | Sangat ringan (RAM kecil), mudah di-deploy untuk internal & self-host, zero network overhead antar modul, tapi tetap bisa dipecah per crate nanti. | Perlu disiplin batas crate (tidak boleh bypass domain trait / cross-table SQL). |
| **ADR-002** | **PostgreSQL + `pgvector` + `Tantivy`** (tanpa Elasticsearch/Qdrant terpisah di mode standar) | Menghemat RAM gigabyte-an dan memangkas kompleksitas operasional *Self-Host* secara drastis. | Untuk skala sangat masif (>100M chunk), layer search/vector tetap diabstraksi di belakang trait agar bisa dipindah ke Quickwit/Qdrant. |
| **ADR-003** | **Custom ReBAC Permission Engine di Rust** | Satu sumber kebenaran ACL untuk Workspace, Base, Search, & AI Copilot tanpa sidecar Go eksternal. | Membutuhkan unit & property testing ketat untuk mencegah bug rekursi/privilege escalation. |
| **ADR-004** | **`IronCalc` (Rust + WASM)** untuk Sheets | 100% native Rust, lisensi MIT/Apache-2.0, formula & `.xlsx` identik di browser (WASM) dan server (Rust). | Perlu membangun UI Canvas Grid React sendiri (namun memberi kontrol UX & performa penuh). |
| **ADR-005** | **Forms & Approvals di atas Engine Base** | Nol duplikasi penyimpanan, respons form & arsip approval langsung mendapat kekuatan Views, Dashboard, dan Automation Base. | Skema `achilles-base` harus dirancang sangat solid dan fleksibel sejak Wave 2. |
| **ADR-006** | **Trait `MediaPlane` untuk Meetings** | Mengisolasi kompleksitas WebRTC SFU agar bisa mulai cepat (LiveKit Apache-2.0) namun bebas beralih ke pure-Rust (`str0m`) di masa depan. | Menambah 1 layer abstraksi tipis di `achilles-meetings`. |
