# Product Requirements — Achilles

| Metadata | Detail |
| :--- | :--- |
| **Product Name** | **Achilles** |
| **Document Status** | Draft v1.8 (W4/W5 ditukar: Workspace sebelum Tasks; Chat Engine, Decoupled Email Plan & 8-Wave + 2-Track Production Roadmap) |
| **Target Platform** | Web Application (Web-first) |
| **Planned Tech Stack** | Frontend: Vite + React · Backend: Rust |
| **Target Segment** | Internal Teams → Mid-Market → Enterprise |
| **Core Value Proposition** | All-in-one Collaboration & Productivity Suite (Lark + Google Workspace) dengan **Built-in Permission-Aware AI Copilot & Custom Agents** |

---

## 1. Executive Summary & Product Vision

### 1.1 Latar Belakang Masalah
Organisasi modern umumnya terjebak di antara dua ekstrem:
1. **Tool Sprawl:** Menggunakan Slack untuk chat, Zoom untuk meeting, Google Workspace untuk dokumen/sheet/slide, Notion/Airtable untuk database operasional, dan Jira/Asana untuk task — menyebabkan biaya lisensi membengkak, konteks terpecah, dan data sulit diakses oleh AI secara terpadu.
2. **Suite yang Terfragmentasi atau Kaku:** Suite tradisional (seperti Google Workspace) kuat di dokumen & spreadsheet namun lemah di komunikasi real-time, database operasional (*no-code base*), dan workflow approval. Sebaliknya, suite modern (seperti Lark) sangat kuat di integrasi chat & Base namun sering membingungkan user di batas antara Docs/Sheets/Base dan memiliki keterbatasan kontrol privasi/AI untuk sebagian enterprise.

### 1.2 Visi Produk
**Achilles** adalah *all-in-one digital workspace* berbasis web yang menyatukan komunikasi (**Message, Meetings, Calendar, Contacts**), produksi dokumen & data operasional (**Workspace Hub: Drive, Wiki, Docs, Sheets, Slides, Forms, Base**), dan eksekusi kerja (**Tasks & Approvals**) dalam satu platform kohesif — ditenagai oleh **Built-in AI Copilot & First-Class Agents** yang memahami konteks lintas modul secara aman sesuai hak akses (*permission-aware*).

### 1.3 Diferensiasi Utama
- **Unified Workspace Hub (Anti Tumpang Tindih):** Satu pintu untuk file, dokumen tradisional (Docs, Sheets, Slides), survei (Forms), dan aplikasi data relasional (Base), dengan batas kegunaan jelas namun saling terhubung di level engine.
- **Balanced UX (Chat-Centric & Hub-Centric):** Mengakomodasi dua gaya kerja — user yang hidup di chat (ala Lark) maupun user yang bekerja langsung di dokumen/kalender (ala Google Workspace).
- **Native Permission-Aware AI Copilot & Agents:** AI tertanam di setiap modul (bukan sekadar chatbot terpisah), mendukung kustomisasi Agent (`Personal | Team | Organization | Project`), hanya mengakses data sesuai hak akses user, serta siap mendukung *Bring Your Own Key (BYOK)* / *Private LLM* untuk standar enterprise.
- **High-Performance Rust Core:** Dibangun untuk real-time collaboration berlatensi rendah, hemat sumber daya, dan siap melayani deployment SaaS maupun Self-Hosted Enterprise di masa depan.

---

## 2. Target Audience, Personas & Deployment Strategy

### 2.1 Target Segmen
1. **Internal Organization (Dogfooding / Initial Adoption):** Tim lintas fungsi (Engineering, Product, Ops, HR, Finance) untuk validasi alur kerja harian end-to-end.
2. **Startup & Growing Companies (SME / Mid-Market):** Tim yang ingin memangkas *tool sprawl* dengan satu suite modern plus AI Copilot & Agents bawaan.
3. **Enterprise:** Organisasi besar yang membutuhkan struktur organisasi kompleks, *SSO/SCIM*, *RBAC* granular, *Audit Log*, *Data Loss Prevention (DLP)*, dan *AI Governance*.

### 2.2 User Personas Utama
| Persona | Kebutuhan Utama | Modul Prioritas |
| :--- | :--- | :--- |
| **Knowledge Worker / IC** | Komunikasi cepat, rapat efisien, kolaborasi dokumen, satu daftar tugas harian yang jelas. | Message, Meetings, Calendar, Docs, My Tasks, AI Copilot & Agents |
| **Operations / Project Manager** | Tracking proyek terstruktur, form input tim/klien, dashboard KPI, automasi notifikasi. | Base, Forms, Sheets, Calendar, Tasks, Agents |
| **People Manager / Executive** | Review cepat, approval pengajuan dari chat/inbox, ringkasan progres lintas proyek tanpa buka banyak tab. | Approvals, Global AI Copilot, Meetings (AI Minutes), Slides |
| **IT / Security Admin (Enterprise)** | Manajemen user berbasis Org Chart, SSO, kontrol akses eksternal, kepatuhan data & kontrol AI/Agents. | Admin Console, Contacts/Directory, Agents Governance, Audit Logs, DLP |

### 2.3 Strategi Deployment: *"Cloud-First, Self-Host Ready"*
Keputusan komersial (SaaS vs On-Premise) dapat difinalisasi belakangan, namun **arsitektur produk wajib didesain *Self-Host Ready* sejak hari pertama**:
- Isolasi data *multi-tenant* eksplisit (`org_id` / `tenant_id` di seluruh entitas inti).
- Tidak bergantung pada layanan cloud proprietary yang terkunci (abstraksi untuk Object Storage S3-compatible, Database, Cache/Broker, dan LLM Provider).
- Konfigurasi berbasis *environment* dan *container-friendly* agar mudah dideploy di infrastruktur SaaS maupun *private cloud / on-premise* enterprise.

---

## 3. Information Architecture & UX Principles

### 3.1 Filosofi UX: Seimbang (*Balanced Chat + Hub*, Minimalis & *Progressive Disclosure*)
- **Untuk pengguna Chat-Centric:** Dari dalam chat/grup (dengan avatar monogram grup yang jelas tanpa simbol `#`) bisa langsung mengundang/me-`@mention` **Agents**, membuat Meeting, membuat/membagikan Doc/Sheet/Slide/Base (otomatis mewarisi akses anggota chat), mengonversi pesan menjadi Task, dan menyetujui *Approval Card* langsung di thread.
- **Untuk pengguna Hub-Centric:** Setiap modul dapat dibuka sebagai workspace mandiri yang fokus penuh tanpa gangguan notifikasi chat, dengan *progressive disclosure* (aksi sekunder seperti filter lanjutan, panel detail, dan aksi per baris muncul saat dibutuhkan/hover agar layar tetap tenang).

### 3.2 Struktur Navigasi Global (Web App)
```text
[Global TopBar — 56px]
├── Left Controls       → Logo Home + Back/Forward History (Alt+← / Alt+→) + Module Panel Toggle + Clickable Breadcrumbs + Watermark Indicator
├── Mode Switcher       → Live Prototype ↔ Requirements & Architecture
└── Right Controls      → Opt-In Project Scope Switcher (All Projects ↔ Scoped Project) + Global Search (Cmd/Ctrl + K di Docs) + Copilot Toggle (Cmd/Ctrl + J)

[Primary Left Navigation Sidebar — Lark-Style Collapsible: 220px ↔ 64px]
├── Top Controls        → User Avatar (Presence + 5-Persona Live RBAC Switcher: Org Admin, Team Lead · Eng, Team Lead · Finance, Member · Eng, External Guest) + Tombol '+' Quick Create + Collapse Toggle
├── Global Search       → Search Bar (Cmd/Ctrl + K) — Command Palette lintas semua modul (termasuk Agents, menghormati Project Scope & RBAC)
├── ─── Modules ───
├── Home / Inbox        → 2-State Agentic-First: (1) Overview (Greeting + DND + Inline Copilot + @Agent Selector + Multi-Session History + Inbox/Today/Files) ↔ (2) Full-Height Inline Copilot Conversation + Overview Rail
├── Chat (Messenger)    → Lark-style Group Chat (Monogram Avatar), DM & Agent DM dengan per-user unread tracking (unreadByUser), @mention Channel Agents (Intersection RBAC), Threads, Urgent/Buzz, Pinned Tabs
├── Mail                → Email terintegrasi (Inbox, Starred, Sent, Drafts, Archive, Compose terscope & konversi ke Task/Chat)
├── Calendar            → Personal, Team (Free/Busy teammate masking), & Room Calendars + Dual Timezone
├── Meetings            → Join/Create Meeting, Scheduled Meetings, Recordings & AI Minutes (dengan validasi izin Co-Viewing Doc)
├── Workspace (Hub)     → 1 Pintu untuk Drive, Spaces (Company/Team/Private), Docs, Sheets, Slides, Forms, Base + Live Card Thumbnail Previews + Multi-Project Linking (projectIds) + Read-Only View Enforcement
├── Tasks               → 3 Scope: My Tasks (UTC-safe ISO Date Hub), Issues (Triage + Reported by Me), & Projects (Jira-Level Agile, visibility company/team/private, optional defaultSpaceId & Team Owner)
├── Approvals           → Dedicated Approval Inbox + Request Submission Modal + Base-Backed Audit
├── Contacts            → Org Chart / Internal Directory, Teams Self-Service, Groups, AI Agents Directory & External Contacts (terisolasi untuk External Guest)
├── Agents              → First-Class AI Agents Directory, Playground, Studio Builder (Personal/Team/Org/Project), & Audit Log
├── ───────────────
├── Admin Console       → Teams & Spaces Directory, Enterprise Security, DLP/Watermark, SSO, AI & Agents Governance, Audit Logs (khusus Org Admin)
└── Workspace Footer    → Active Workspace Card + Light/Dark Theme Toggle
```

### 3.3 Kebijakan Akses Eksternal (Phase Baseline — External Guest Isolation)
Seluruh akun tamu eksternal (`orgRole: 'guest'`) beroperasi dalam mode **Zero-Leak Isolation** lintas modul:

| Modul | Akses Eksternal (`orgRole: 'guest'`) | Batasan & Kontrol Keamanan |
| :--- | :--- | :--- |
| **Chat (Messenger)** | **Undangan Grup & DM Terbatas** | Tamu hanya melihat Group Chat & DM yang mengundangnya (`memberIds`); grup beranggotakan tamu ditandai badge **`External Guest`**; tidak bisa membuat grup internal; member picker & lampiran file otomatis dibatasi ke kolaborator & aset yang sah. |
| **Mail** | **Mailbox Pribadi & Compose Ter-scope** | Hanya melihat email milik sendiri (`ownerId`) dan saran penerima compose dibatasi ke kolaborator yang relevan. |
| **Contacts** | **Shared Collaborators & My Organization** | Hanya melihat rekan internal yang berbagi Channel, Project, atau Space dengannya (**Shared Collaborators**) serta kontak organisasi eksternalnya sendiri (**My Organization**, belum dibuat). **Org Chart internal, Teams, User Groups, dan kontak klien lain disembunyikan total.** |
| **Calendar** | **Event Terundang Saja** | Hanya melihat event yang mengundangnya (`attendeeIds`); kalender **Rooms** disembunyikan dan jadwal Free/Busy rekan internal tidak pernah diekspos. |
| **Meetings** | **Wajib Akun & Peserta Terdaftar** | Hanya mengakses meeting di mana tamu terdaftar sebagai `hostId` atau `participantIds`. |
| **Workspace Hub** | **Guest Access Terbatas** (ala Google Workspace) | Hanya melihat file/Space yang dibagikan secara eksplisit (*Viewer / Commenter / Editor*). **Tidak dapat** mengorganisasi/memindah file bersama (`canMoveAsset` hanya untuk file milik sendiri) maupun membagikan ulang (*re-share*) file milik organisasi (`canShareAsset` ditolak). **Forms** tetap mendukung *Public Submission* terkelola. |
| **Tasks & Approvals** | **Project Terbatas & Tanpa Triage Internal** | Hanya melihat proyek & task di mana tamu menjadi anggota/reporter; hanya mengakses approval yang melibatkannya. |
| **AI Copilot & Search** | **Permission-Scoped RAG** | Indeks `⌘K` dan sitasi Copilot hanya merujuk aset, chat, task, dan meeting yang sah untuk tamu tersebut. |

### 3.4 Arsitektur Organisasi 3-Pillar (`Organization → Teams / Spaces → Projects`)
Untuk menjaga kesederhanaan navigasi (kombinasi terbaik Lark + Linear, maksimal **3 layer datar tanpa *nested sub-spaces* yang membingungkan**), Achilles memisahkan konsep organisasi dan inisiatif kerja secara tegas:

| Pillar | Lokasi Utama | Fungsi & Batas Tanggung Jawab |
| :--- | :--- | :--- |
| **Organization (`RantAI`)** | Top-level Tenant (`org_id`) | Batas isolasi keamanan, billing, SSO/SCIM, dan kebijakan DLP/AI Governance. |
| **Team** (`@handle`, Lead, Members) | `Contacts → Teams` & `Admin → Teams & Spaces` | Grup manusia & hak akses (RBAC/ABAC) untuk `@mention`, routing **Approvals**, kepemilikan **Space**, dan `ownerTeamId` di **Projects**. Pembuatan Team menyertakan opsi default aktif `[✓] Auto-create linked Space in Workspace`. **Team Lead (`orgRole: 'member'`)** dapat mengelola anggota timnya di `Contacts → Teams` tanpa akses Admin Console, sementara edit `@handle`, penggantian Lead, dan pembuatan/penghapusan Team tetap khusus **Org Admin**. |
| **Space** (`company \| team \| private`) | `Workspace → Spaces` | Kontainer konten persisten yang menyimpan **Docs, Wiki, Sheets, Slides, Forms, dan Base** (`spaceId`) dengan granularitas `defaultAccess` (`view \| edit`), `managerIds`, dan `memberIds` (untuk Private Spaces). Mendukung **Company Spaces** (*Company Handbook* `view`-default), **Team Spaces** (`teamId`), dan **Private Spaces** (*Executive & HR Confidential*). File di dalam Space bersifat umum/unlinked secara default dan dapat ditautkan secara opsional ke satu atau banyak Project. |
| **Project** (`Opt-In Project Scope`, `visibility`, `defaultSpaceId?`, `instructions?`, `ownerTeamId?`) | `TopBar Project Switcher` & `Tasks → Projects` | Inisiatif kerja terbatas waktu (*finite goal-driven initiative*) dengan Sprint/Board/Backlog/Timeline. Mendukung visibilitas **`company` \| `team` \| `private`**, opsional **`defaultSpaceId`** (penempatan default file baru saat scope proyek aktif), **`instructions` / `description`** untuk konteks Copilot level proyek, dan relasi *many-to-many* ke aset Workspace (`WorkspaceAsset.projectIds[]`). Dapat dimiliki oleh satu Team (`ownerTeamId`) sambil tetap **cross-functional**; keputusan Triage mengikuti `canTriageProject`. |

### 3.5 Pola Create Terpadu (`+` 2-Tier)
Seluruh modul memakai pola pembuatan dua tingkat agar user selalu menemukan aksi "buat baru" di tempat yang sama:
1. **Tingkat 1 (Quick Create Global):** Tombol `+` di AppRail dan **Quick Actions** di Command Palette (`⌘K`) menampilkan aksi lintas modul, misalnya `New Event`, `New Meeting`, dan `New Request`.
2. **Tingkat 2 (Tombol Modul):** Setiap modul memiliki tombol `+ New ...` di header-nya yang membuka dialog khusus modul tersebut.

Alur utama yang sudah diselesaikan:
- **Calendar `+ New Event`:** Dialog event memiliki toggle opsional **Add Achilles Video Room** yang otomatis memesan video room. Waktu mulai dan durasi tidak dibatasi ke jam kerja: klik slot di luar jam kerja (termasuk malam hari) membuka form pada jam slot tersebut dengan pemberitahuan di luar jam kerja, dan hanya nilai default tanpa slot terpilih yang mengikuti jam kerja.
- **Meetings `+ New Meeting`:** Meeting berjalan melalui siklus `upcoming` → `live` (tombol **Start Meeting**) → `recorded` (tombol **End Meeting**). Meeting yang dijadwalkan dapat menandai slot waktu di kalender Work Week user, sehingga Calendar dan Meetings tetap sinkron.
- **Approvals:** Header Approvals selebar penuh, dengan tombol `New Request` untuk pengajuan baru. Saat approver memutuskan, requester menerima notifikasi di Notification Center. Keputusan juga dikirim sebagai pesan status ke Chat channel yang terhubung, dan counter unread anggota channel diperbarui.
- **AppRail & Command Palette:** Keduanya menjadi pintu masuk Quick Actions yang sama, sehingga aksi `New Event`, `New Meeting`, dan `New Request` tersedia tanpa membuka modul terlebih dahulu.

---

## 4. Functional Requirements (Detail per Modul)

### 4.1 Platform Core, Navigation History & Identity
Fondasi lintas seluruh modul:
- **Authentication:** Email/Password, Magic Link, MFA/2FA (TOTP/Passkey), serta Enterprise SSO (SAML 2.0, OIDC).
- **Multi-Tenant Organization:** Satu akun dapat tergabung di satu atau beberapa organisasi (*workspace switcher*), dengan isolasi data ketat antar organisasi dan role organisasi (`owner | admin | member | guest`).
- **Unified TopBar Navigation & Opt-In Project Scope:**
  - **Global Back/Forward History (`Alt+←` / `Alt+→`):** Menyimpan riwayat navigasi lintas modul, Space, dokumen, tab Admin/Contacts, dan Project Scope (hingga 50 snapshot) dengan **RBAC-safe restoration** (otomatis membersihkan modul/Space/aset/project yang tidak lagi diizinkan apabila role atau persona berubah).
  - **Clickable Breadcrumbs:** Menampilkan jalur konteks aktif (misal `Workspace / Product & Engineering / Q4 Roadmap`) agar user dapat melompat balik 1-klik.
  - **Opt-In Project Scope Switcher:** Dropdown di kanan TopBar untuk beralih antara **`All Projects`** dan proyek aktif tertentu. Saat proyek dipilih, **Home** (Copilot, Inbox tasks, Recent Files), **Workspace**, **Tasks**, **Copilot (`⌘J`)**, dan **Global Search (`⌘K`)** otomatis terfilter ke proyek tersebut, sementara modul komunikasi/kalender global (**Chat, Mail, Calendar, Meetings, Approvals, Contacts**) tetap berjalan utuh tanpa terpotong.
- **Global Search (`Cmd/Ctrl + K`):** Pencarian instan & filter lintas Message, Contacts, Calendar Events, Meeting Transcripts, Docs, Sheets, Slides, Forms, Base records, dan Tasks — 100% menghormati *permission* user (`canViewAsset`, menyembunyikan aset Private Space / `My Drive` orang lain / Team lain) serta memprioritaskan atau menyaring hasil sesuai **Project Scope** aktif.
- **Fail-Closed Unified Notification Center:** Menggabungkan `@mentions`, balasan thread, komentar dokumen, undangan kalender, assignment task, dan permintaan approval dengan pengaturan *Do Not Disturb (DND)* dan preferensi per modul. Setiap notifikasi wajib memiliki `recipientId` eksplisit dan dievaluasi secara **fail-closed** (`canViewNotification`: notifikasi tanpa `recipientId` cocok tidak pernah terekspos ke user lain).

---

### 4.2 Contacts (Directory, Teams Self-Service & Org Chart)
Menjadi *source of truth* identitas dan struktur pelaporan yang digunakan oleh Message, Calendar, Workspace Permissions, dan Approvals.

- **Internal Directory & Org Chart:**
  - Hierarki departemen / divisi multi-level (*Department Tree*).
  - Relasi pelaporan (*Direct Manager / Reporting Line*) untuk kebutuhan routing *Approvals* dan eskalasi.
  - **User Profile Card:** Nama, jabatan, departemen, zona waktu, jam kerja, status ketersediaan (*Available, In a Meeting, Busy, OOO* — tersinkronisasi otomatis dengan Calendar & Meetings), tombol cepat (*Message, Call/Meet, View Calendar*).
- **Teams Self-Service (`Contacts → Teams`):**
  - Menampilkan daftar seluruh **Teams** organisasi (`@handle`, Team Lead, daftar anggota, serta tautan langsung ke linked **Space** jika user memiliki izin `canViewSpace`).
  - **Team Lead (`orgRole: 'member'`) & Org Admin** dapat membuka dialog **Manage Team** untuk menambah/mengeluarkan anggota tim. Bidang struktural sensitif (ubah `@handle`, ganti Team Lead, dan **Delete Team**) tetap dikunci khusus untuk **Org Admin**.
- **Groups / User Groups & External Contacts:** Grup lintas departemen yang dapat di-`@mention` atau diberi akses massal, serta direktori kontak eksternal (klien, vendor, partner) untuk kolaborasi Guest dan undangan Calendar.
- **External Guest Isolation (`orgRole: 'guest'`):** Tamu eksternal tidak melihat *Org Chart* internal, daftar *Teams*, *User Groups*, ataupun kontak klien/vendor eksternal lain. Tampilan Contacts untuk Guest otomatis dibatasi hanya pada **Shared Collaborators** (anggota internal yang berbagi Channel, Project, atau Space dengannya) dan **My Organization** (kontak dari domain email eksternal milik Guest sendiri, belum dibuat).

---

### 4.3 Message (Lark-Style Group Chat & DM Core)
Sistem komunikasi real-time internal dan kolaborasi tamu terisolasi berkecepatan tinggi.

- **Tipe Percakapan (Lark-Style — Tanpa Open "Browse Channels"):**
  - *Direct Message (1:1)* dan *Group Chat* berbasis undangan keanggotaan eksplisit (`memberIds[]`) tanpa model Slack-style open *Browse Channels* agar batas privasi antar tim tetap bersih.
  - *Team-Synced Group Chat* (`deptSynced`) yang menyinkronkan anggota dari Team / Contacts secara terkendali.
  - *Peran Grup:* setiap Group Chat punya satu `owner`, beberapa `admin`, dan `member`; owner dan admin mengeluarkan anggota, hanya owner yang mengangkat atau menurunkan admin dan menyerahkan kepemilikan, tamu tidak pernah menjadi owner atau admin, owner harus menyerahkan kepemilikan sebelum keluar, dan saat owner dinonaktifkan kepemilikan pindah otomatis ke admin aktif tertua, lalu ke anggota internal aktif tertua.
- **Per-User Read/Unread Tracking (`unreadByUser`):**
  - Status belum dibaca disimpan per pengguna (`unreadByUser[userId]`) — membaca atau mengirim pesan di satu akun tidak mengosongkan counter unread anggota lain.
- **External Guest Isolation & Badge:**
  - Grup yang mengikutsertakan akun tamu eksternal menampilkan badge **`External Guest`** di header dan daftar percakapan, serta membatasi pemilih anggota (*Add Members* / *New DM*) dan pemilih lampiran file hanya pada kolaborator & aset yang diizinkan (`getCollaboratorIdsForGuest`, `canViewAsset`). Tamu eksternal tidak dapat membuat grup chat internal.
- **Fitur Pesan & Interaksi:**
  - Rich text formatting, code block, `@mention` user/grup/all, link dokumen/grup, emoji reactions, quote/reply, dan **Threads** untuk menjaga percakapan tetap rapi.
  - **Rich Link Preview & Action Cards:** Menempel link Doc/Sheet/Slide/Form/Base otomatis menampilkan kartu preview interaktif (judul, pemilik, tombol minta akses jika belum punya akses). Mendukung kartu interaktif untuk *Approval* dan *Meeting Invite*.
  - **Urgent / Buzz Message:** Notifikasi prioritas tinggi dengan indikator baca (*read receipt* per anggota di grup/DM).
  - **File & Media Sharing:** Upload lampiran langsung ke chat, preview inline (gambar, PDF, video), serta opsi *"Save to Drive"*.
  - **Pin, Bookmark & Chat Tabs:** Sematkan pesan penting dan sematkan *Pinned Tabs* di bagian atas grup (misal: tautan langsung ke Base proyek atau Wiki tim).
- **Integrasi & Otomasi:**
  - Incoming/Outgoing Webhooks & Custom Bots untuk notifikasi CI/CD, alert monitoring, atau integrasi internal.
  - Konversi pesan apa saja menjadi **Task** (1 klik) atau **Follow-up Calendar Event**.

---

### 4.4 Calendar (Time, Free/Busy Masking & Resource Management)
Pengelolaan jadwal individu, tim, dan aset organisasi.

- **Multi-Calendar Views:** Day, Week, Month, dan Rooms (tipe `CalendarViewMode`: `day | week | month | rooms`), dengan zona waktu utama default `WIB (GMT+7)` serta dukungan *Multi-Timezone* opsional lewat popover header sumbu waktu (`GMT+7`) untuk memilih zona waktu primer maupun mengaktifkan kolom zona waktu sekunder (`WITA`, `WIT`, `SGT`, `UTC`, atau `PST`). Work Week dan Agenda belum tersedia pada prototipe v1.5.
- **Tipe Kalender:**
  - *Personal Calendar* & *Working Hours / OOO Status*.
  - *Team / Shared Calendar* (misal: jadwal rilis, jadwal cuti tim, jadwal on-call).
  - *Resource / Room Calendar* (booking ruang rapat fisik atau perangkat kantor dengan deteksi konflik otomatis; disembunyikan otomatis dari akun *External Guest*).
- **Full Real-Date Calendar (`Day | Week | Month | Rooms`):**
  - *Tanggal nyata (ISO `YYYY-MM-DD`):* Setiap event menyimpan tanggal kalendernya sendiri, bukan indeks hari statis. Navigasi Day, Week, dan Month berjalan di atas tanggal nyata, termasuk bulan dengan 28, 29, 30, atau 31 hari dan tahun kabisat.
  - *Mini-calendar di sidebar:* Panel Calendar menampilkan kalender bulanan interaktif (shadcn `Calendar` di atas `react-day-picker`). Pengguna dapat menelusuri bulan secara terpisah dari tanggal yang dipilih. Sel hari libur, hari non-kerja, dan hari yang memiliki event ditandai secara visual.
  - *Toggle hari non-kerja:* Tombol toggle menampilkan atau menyembunyikan hari non-kerja, dan nonaktif secara default. Week view menyembunyikan kolom hari non-kerja, sedangkan Month view meredupkan sel hari non-kerja.
  - *Header satu baris:* judul periode (bulan untuk Week dan Month, tanggal untuk Day dan Rooms, plus nomor minggu ISO di Week bila muat), *Today*, panah sebelumnya/berikutnya, menu tampilan, *Smart schedule*, dan *New event*. Tombol pintas `D`, `W`, `M`, `R` mengganti tampilan dan `T` kembali ke hari ini, kecuali saat mengetik, saat memegang tombol modifier, atau saat dialog, popover, menu, atau daftar pilihan terbuka. Bila header sempit, label *Smart schedule* dan *New event* menjadi ikon, dan di bawah ±480 px judul mendapat barisnya sendiri.
  - *Copilot Smart Schedule:* Tombol *Smart schedule* mencari slot kosong di minggu berjalan. Pencarian hanya memilih hari kerja yang bukan hari libur, mengutamakan pukul 14:00 dan 15:00, dan melewati slot yang bentrok dengan jadwal peserta. Slot dengan ruang rapat yang bebas diutamakan. Jika semua ruang penuh, pencarian memakai slot tanpa ruang fisik. Akun `guest` tidak memakai ruang fisik.
- **Jam Kerja & Hari Libur per Organisasi:** Owner dan Admin mengatur `OrganizationCalendarSettings` di Admin Console, pada `Admin → Teams & Spaces`, panel *Calendar, Working Hours & Holidays*. Pengaturan meliputi:
  - `workingDays`: hari kerja dengan skala JS (0 = Minggu sampai 6 = Sabtu).
  - `workStartHour` dan `workEndHour`: jam kerja organisasi. Grid Rooms menampilkan seluruh hari 00:00–24:00 dan terbuka di jam kerja. Di grid Day dan Week, jam sebelum dan sesudah jam kerja dilipat menjadi satu baris tipis per sisi (bawaan: keduanya terlipat). Baris lipatan menghitung acara dan blok sibuk di dalamnya ("2 events", "1 busy"); satu klik membuka lipatan tanpa menggeser posisi scroll, dan tombol *Fold* di kolom jam melipatnya lagi. Pilihan lipatan disimpan per orang di `localStorage` browser (`achilles.calendarHours.v1`) dan tetap ada setelah ganti persona atau logout. Notifikasi untuk acara di dalam lipatan membuka lipatan itu sementara. Bila jam yang terbuka lebih pendek dari panel, tinggi tiap jam membesar sampai grid mengisi panel.
  - `weekStartsOn`: awal minggu, Senin (1) atau Minggu (0).
  - `holidays`: daftar `CompanyHoliday` dengan jenis `public` (libur nasional) atau `company` (libur perusahaan).
  
  Pengaturan berlaku untuk semua kalender, pemilih tanggal, dan jadwal. Hari libur ditandai dan dilewati oleh Smart Schedule, tetapi tidak memblokir event manual. Anggota non-admin hanya dapat membaca.
- **Jam Kerja Pribadi:** Grid Day dan Week melipat jam di sekitar jam kerja milik orang yang membukanya. Urutan sumbernya: pilihan orang itu di browser ini (baris *Working hours* di sidebar Calendar, popover dengan *Start* dan *End* per setengah jam; *End* hanya menawarkan jam setelah *Start*), lalu `workingHours` di profil direktori orang itu (diisi admin lewat profil anggota, dikonversi dari zona waktu profil ke zona kalender), lalu jam kerja organisasi. Pilihan di browser disimpan per orang di `localStorage` (`achilles.calendarHours.v1`), tetap ada setelah ganti persona atau logout, dan dihapus dengan *Use profile hours* atau *Use company hours*. Kalender orang lain dilipat di sekitar jam di profil orang itu. Peringatan "outside your working hours" di form event selalu memakai jam orang yang membuat acara, juga saat kalender orang lain terbuka. Smart Schedule dan Rooms tetap memakai jam kerja organisasi.
- **Meeting Room Booking & Anti Double-Booking:**
  - Tampilan `Rooms` berupa timeline per ruang rapat. Klik sel jam yang kosong membuka form event dengan ruang dan jam tersebut sudah terisi.
  - Filter kapasitas (`Any`, `4+`, `6+`, `10+`) dan filter fasilitas dibangun dari field `equipment` pada data ruang organisasi, tanpa daftar fasilitas yang di-hardcode.
  - Indikator status live (`In use` atau `Available now`) dihitung dari jam saat ini untuk hari ini di jam berapa pun, dengan membandingkan instan booking (termasuk booking yang dimulai hari sebelumnya).
  - Bentrok diperiksa di UI dan di store. Form event menampilkan status `Booked` atau `Available` per ruang secara real-time. Store `addCalendarEvent` menolak booking yang bentrok, mencatat audit `ROOM_BOOKING_CONFLICT`, dan memakai helper `getRoomConflicts`.
  - RBAC: akun `guest` eksternal tidak melihat opsi view Rooms. Upaya booking ruang oleh guest diblokir dan tercatat sebagai `CALENDAR_ROOM_BOOKING_BLOCKED`. Event guest dengan layer `rooms` diturunkan ke layer `personal`.
- **Unified DatePicker Primitive:** Seluruh pemilihan tanggal memakai `DatePicker` (`components/ui/date-picker.tsx`), yaitu Base UI `Popover` yang berisi shadcn `Calendar`. Picker menandai hari libur dan hari non-kerja perusahaan, serta mendukung `minDate`, `clearable` untuk field opsional, dan `variant="cell"` untuk sel Base Grid. Pemakaian per modul: Calendar (form event), Meetings (tanggal meeting), Tasks (due date), Base Grid (kolom tanggal), dan Admin (form hari libur). Aturan: modul tidak memakai `<input type="date">` maupun `<select>` native.
- **Free/Busy Teammate Visibility Masking (`getCalendarEventVisibility`):**
  - Evaluasi visibilitas event menghasilkan tiga status tegas: **`full`** (peserta langsung atau *Room Calendar* untuk user internal), **`busy`** (rekan satu `Team` pada kalender internal melihat blok **`Busy · <Nama>`** dengan indikator kunci tanpa membocorkan judul rapat, lokasi, peserta lain, maupun catatan agenda), dan **`hidden`** (event di luar tim atau seluruh jadwal rekan internal bagi *External Guest*).
- **Event & Scheduling:**
  - *Free/Busy Availability Checker* & *Find a Time* lintas peserta dari Contacts/Groups.
  - *Recurring Events* (pola fleksibel & edit *this / following / all events*).
  - Lampiran agenda berupa tautan **Docs** (Meeting Agenda/Notes) dan tombol 1-klik **"Add Achilles Meeting"**.
  - RSVP (*Accept, Decline, Maybe, Propose New Time*) dengan notifikasi sinkron ke Message.
  - *External Calendar Interop:* Import/export `.ics` dan (opsional) sync dua arah dengan Google Calendar / Outlook Calendar via OAuth.

---

### 4.5 Meetings (Video Conferencing & AI Minutes)
Kolaborasi audio/video terintegrasi penuh dengan Calendar, Message, dan AI Copilot.

- **Meeting Lifecycle:**
  - *Instant Meeting* (langsung dari DM/Channel atau halaman Meetings) dan *Scheduled Meeting* (terhubung dengan Calendar Event).
  - *Access Control (Phase Baseline):* Peserta wajib login akun Achilles; hanya `hostId` dan `participantIds` terdaftar yang dapat melihat riwayat rekaman/transkrip (`canViewMeeting`). Host memiliki kontrol *Lobby / Waiting Room*, *Lock Meeting*, dan *Mute All*.
- **In-Meeting Experience:**
  - HD Audio & Video (adaptive bitrate), grid/speaker/spotlight layout, virtual background/blur.
  - *Screen Sharing* (seluruh layar, jendela, atau tab) + *Co-viewing / Live Collaboration* pada Doc/Slide/Base langsung di samping layar video.
  - *In-Meeting Chat*, *Raise Hand*, emoji reactions, dan *Breakout Rooms* (untuk workshop/enterprise).
- **Recording, Transcript & AI Minutes (Killer Feature):**
  - *Cloud Recording* tersimpan otomatis di Workspace/Meetings dengan kontrol akses mengikuti daftar peserta rapat.
  - *Real-time Live Transcription* dengan *Speaker Diarization* (identifikasi pembicara otomatis dari akun peserta) dan dukungan multibahasa (termasuk Bahasa Indonesia & Inggris).
  - **Achilles AI Minutes:** Pasca-rapat, otomatis menghasilkan dokumen terstruktur berisi: Ringkasan Eksekutif, Poin Diskusi Utama, Keputusan (*Key Decisions*), dan **Action Items** lengkap dengan PIC & tenggat waktu yang bisa didorong 1-klik ke **My Tasks** atau **Base**.

---

### 4.6 Workspace Hub (Unified Drive, Spaces, Office & Base)
Satu hub navigasi dengan tipe aset yang jelas saat user klik **`+ New`**, sehingga tidak ada kebingungan antara fitur Office dan Base.

#### A. Drive, Spaces, Strict My Drive Privacy & Project Linking
- **Struktur Penyimpanan:** *All Files*, *My Drive* (pribadi), *Shared with Me*, *Starred*, dan *Trash/Recovery*.
- **Strict Personal `My Drive` Privacy (Zero Admin Bypass):** Aset personal di `My Drive` yang tidak ditempatkan di Space (`!asset.spaceId && asset.driveSection === 'my-drive'`) bersifat **eksklusif milik pemilik (`ownerId`) dan tamu yang diundang eksplisit**. **Org Admin maupun Team Lead tidak memiliki akses bypass** untuk menelusuri atau mengindeks *My Drive* pribadi karyawan lain.
- **Workspace Spaces (`company | team | private`) & Access Granularity:** Kontainer konten datar (maksimal 3 layer: `Organization → Space → Asset`, tanpa sub-space berlapis) yang menyimpan Docs, Wiki, Sheets, Slides, Forms, dan Bases via `spaceId`, dilengkapi `defaultAccess: 'view' | 'edit'`, `managerIds[]`, dan `memberIds[]`:
  - **Company Spaces** (misal *Company Handbook*, `defaultAccess: 'view'`): terlihat oleh seluruh anggota non-guest, tetapi **read-only** bagi anggota biasa dan hanya dapat diedit/dikelola oleh Org Admin atau `managerIds[]` (tombol `+ New`, `Move to Space`, dan *Space Settings* otomatis terkunci sesuai izin).
  - **Team Spaces** (misal *Product & Engineering*, *Finance & Ops*): tertaut ke sebuah `Team` (`teamId`), hanya terlihat oleh anggota/lead Tim terkait (serta Org Admin) dan mendukung *auto-create* 1-klik saat membuat Team baru.
  - **Private Spaces** (misal *Executive & HR Confidential*): ruang isolasi ketat yang hanya terlihat dan dapat diakses oleh `managerIds[]` dan `memberIds[]` yang terdaftar secara eksplisit (termasuk dikelola langsung lewat checklist anggota pada *Space Settings* / *Create Space*).
  - **Org Space Creation Policy:** Tombol **`+ New Space`** di Workspace mengikuti kebijakan organisasi (`admins_only | admins_and_leads | all_members`, default `admins_and_leads`).
  - Membuat aset baru (`+ New`) saat berada di dalam suatu Space yang dapat diedit (`canEditInSpace`) otomatis menempatkan aset tersebut di Space aktif; bila sedang aktif di suatu **Opt-In Project Scope**, file baru otomatis ditautkan ke proyek tersebut dan diarahkan ke `defaultSpaceId` proyek jika diizinkan.
- **General Unlinked Space Files & Multi-Project Linking (`projectIds[]`):**
  - Dokumen di dalam Space bersifat umum (*unlinked*) secara bawaan sehingga tim tidak dipaksa menautkan setiap SOP atau catatan ke proyek.
  - Melalui dialog **`Link to Project...`**, satu aset Workspace dapat ditautkan ke **nol, satu, atau banyak Project (`projectIds[]`)** sekaligus — memisahkan kepemilikan tempat penyimpanan (`Space`) dari konteks inisiatif lintas fungsi (`Project Scope`).
- **Live Thumbnail Previews (Grid View):** Kartu aset di Workspace menampilkan pratinjau visual langsung (*live thumbnail preview*) sesuai tipe aset (cuplikan konten Doc dengan efek blur + badge *Confidential* untuk `aiExcluded`, mini-grid tabel Sheets, pratinjau slide dek, struktur Form, dan stage Base).
- **Universal File Preview & Versioning:** Upload & preview file umum (PDF, gambar, video, audio, arsip) + *Version History* dengan kemampuan *compare & restore*.
- **Sharing & Guest Permission (ala Google Workspace):**
  - Role granular: *Viewer, Commenter, Editor, Manager/Owner* yang ditegakkan oleh `canEditAsset`, `canMoveAsset`, dan `canShareAsset` (External Guest tidak dapat memindahkan file bersama maupun membagikan ulang file milik organisasi).
  - *Permission Inheritance* per Space/folder dengan kemampuan override di level file.
  - *Link Sharing:* Private, Anyone in Organization, atau **External Guest** (dengan opsi masa berlaku link, proteksi password, dan pembatasan download/copy sesuai kebijakan Admin).

#### B. Docs (Collaborative Document)
- Block-based rich collaborative editor real-time (multi-cursor, presence indicator).
- Slash commands (`/`) untuk menyisipkan heading, callout, checklist, code block, tabel ringan, diagram (Mermaid), gambar/video, serta **Live Embed** dari **Base View**, **Sheets Range/Chart**, dan **Slides**.
- `@mention` orang, tanggal, file lain, atau record Base.
- *Inline Comments*, *Resolve Thread*, dan **Suggestion Mode** (*Track Changes* ala Google Docs).
- Import & Export kompatibel dengan `.docx`, Markdown (`.md`), dan PDF.

#### C. Sheets (Full Spreadsheet)
Fokus pada **kalkulasi *free-form*, financial modeling, dan laporan ad-hoc**.
- Multi-sheet tabs, *freeze rows/columns*, *merge cells*, *data validation*, *conditional formatting*, filter & sort.
- Formula engine kompatibel standar Excel/Google Sheets (fungsi matematika, finansial, lookup `VLOOKUP/XLOOKUP/INDEX-MATCH`, teks, tanggal, array formula).
- *Pivot Tables* dan *Charts* (Bar, Line, Pie, Scatter, Combo) yang dapat di-embed ke Docs & Slides.
- Real-time collaborative editing, cell-level comments, dan proteksi range/sheet (*Protected Ranges*).
- Import & Export penuh untuk `.xlsx` dan `.csv`, serta tombol **"Convert/Sync to Base"** untuk memindahkan tabel operasional ke Base.

#### D. Slides (Collaborative Presentation)
- Canvas editor berbasis slide dengan *Layout Templates*, *Master Slide / Brand Themes* (penting untuk enterprise), shapes, teks, tabel, media, dan transisi dasar.
- *Live Embed* chart dari **Sheets** atau **Base Dashboard** (bisa di-refresh 1 klik saat data berubah).
- *Speaker Notes*, *Slide Comments*, dan **Presenter Mode** (terintegrasi langsung dengan *Screen Share* di Meetings).
- Import & Export kompatibel `.pptx` dan PDF.

#### E. Forms (First-Class UI, Unified Base Engine)
> **Prinsip Arsitektur:** Berdiri sendiri secara UX (`+ New Form`) seperti Google Forms agar intuitif bagi user non-teknis, namun di balik layar otomatis menggunakan **Base Table** sebagai *backing storage*.

- **Form Builder Intuitif:** Drag-and-drop field (Short/Long Text, Multiple Choice, Checkbox, Dropdown, Rating/Linear Scale, Date/Time, File Upload, Matrix).
- **Fitur Spesifik Form:** *Multi-page / Sections*, *Conditional Branching Logic* (lompat ke bagian tertentu berdasarkan jawaban), validasi input (email, angka, regex), *Anonymous Mode*, *Quiz/Scoring Mode*, custom header/branding, dan batas waktu/kuota pengisian.
- **Distribusi & Respons:**
  - *Public Link* (bisa diisi tanpa login), *Internal Only* (otomatis merekam identitas responden dari Contacts), atau *Embed iframe*.
  - Tab **Summary** menampilkan ringkasan grafik otomatis & respons individual.
  - Tombol 1-klik **"Open in Base"** (mengubah respons menjadi Kanban/Dashboard/Automation) dan **"Export to Sheets / CSV"**.

#### F. Base (Multi-Table Relational Database, App Studio & Workflow Builder)
Fokus pada **data operasional relasional terstruktur, workflow tim, dan pembuatan aplikasi internal no-code/AI** (Project Management, CRM, Client Portal, ATS/Rekrutmen, Inventory, Ticketing).

- **Template Picker saat `+ New Base`:** User dapat memulai dari **Blank Table** atau memilih template siap pakai (**Project Tracker**, **Sales CRM**, **Issue Tracker**) yang langsung membuat skema kolom dan data contoh terisolasi per Base.
- **Multi-Table Relational Schema:**
  - Satu Base mendukung banyak tabel yang saling terhubung (misal: **Accounts** `1:N` **Initiatives** `1:N` **Milestones**) lengkap dengan Foreign Key (`accountId`, `recordId`) untuk menjaga integritas relasional.
  - Field types kaya: Text, Number, Currency, Single/Multi Select, Date/Duration, **Person (Contacts)**, Attachment, Checkbox, URL/Email/Phone, Rating, Auto-Number, **Formula**, **Two-way Relation (Link to another table)**, **Lookup**, **Rollup** (agregasi otomatis lintas tabel seperti jumlah inisiatif & total budget per Account), dan **AI Field** (kolom yang diisi otomatis oleh AI Copilot).
  - **Schema View (Visual ER Diagram):** Tampilan diagram relasi antar-tabel (`PK`, `FK → Target`, `Rollup`, `AI Field`, kardinalitas `1:N`, serta live row count) dengan navigasi 1-klik ke masing-masing tabel atau ke **App Studio**.
- **Built-in App Studio (*Build Apps on Top of Base* — AI & Manual):**
  - Memungkinkan tim membangun aplikasi internal & portal klien langsung di atas tabel Base (*Claude Artifact × Base sebagai live CRUD database*) melalui dua mode builder:
    1. **Prompt AI Builder:** Generate aplikasi utuh dari instruksi bahasa natural (misal *Client Portal*, *Delivery Pipeline*, *KPI Tracker*, *Intake Hub*), menyimpan *prompt history*, dan melakukan iterasi/refinement bertahap via prompt.
    2. **Manual Visual Builder:** Edit nama/deskripsi aplikasi, pilih *Layout Preset*, atur tabel Base yang terikat (*Source Tables*: Initiatives, Accounts, Milestones), serta toggle widget live (*KPI Summary Strip*, *Quick-Add Form*, *Stage Filter*, *Live Search*, *Inline Stage Edit*, *Account Relation Column*).
  - **Live Artifact Workspace (`Live App` · `Data Bindings` · `Code`):**
    - **Live App:** Menjalankan operasi CRUD 100% langsung ke tabel Base (tambah baris, ubah stage, ubah health account, toggle status milestone) termasuk mode *Full Preview*.
    - **Data Bindings:** Inspeksi tabel yang terhubung, mode akses `READ / WRITE`, kolom terekspos, dan relasi foreign key aktif.
    - **Code Inspector:** Kode TypeScript/React berbasis `@achilles/base-sdk` (`useBaseTable`, `createRecord`, `updateRecord`) yang ter-generate otomatis dan dapat disalin.
  - **1-Click Publish Link:** Publikasikan aplikasi sebagai URL internal/eksternal terkelola (`/apps/:slug`) yang mewarisi kebijakan akses **Base** & **ReBAC**.
- **2-Bar Minimalist Header & Progressive Disclosure:** Header Base dipadatkan menjadi **2 baris ringkas** (*Top Title/Controls* + *Table Tabs & View Switcher*), dengan metadata detail, statistik record, dan AI quick action diakses melalui hover `Info` Popover agar ruang kanvas data tetap lega.
- **Multi-Views di Atas Data yang Sama:**
  - **Table / Grid View** (multi-table tabs, inline relation & rollup, grouping, filtering, sorting).
  - **Board / Kanban View** (drag-and-drop & quick stage transition per status/stage).
  - **Dashboard / Analytics View** (KPI Number Cards, distribusi stage & departemen yang otomatis ter-update dari data Base).
  - **Schema View** (visual ER diagram relasi tabel & field types).
  - **Apps View (App Studio)** (builder AI/Manual + live preview & publish link).
  - **Gantt / Timeline, Calendar & Gallery Views**, serta **Form View** (berbagi engine dengan modul Forms).
- **No-Code Automation:**
  - *Triggers:* Record created/updated, field matches condition, scheduled time, form submitted, button clicked.
  - *Actions:* Update/create record, kirim pesan/kartu ke **Message**, buat event di **Calendar**, buat **Task**, trigger **Approval**, kirim **Webhook/HTTP Request**, atau jalankan **AI Prompt**.
- **Granular Data Permissions (Enterprise):** Pengaturan akses hingga level **Table, View, Column, Row, dan Published App**.

#### Ringkasan Batas Tegas: Sheets vs Base
| Dimensi | **Sheets** | **Base** |
| :--- | :--- | :--- |
| **Use Case Utama** | Kalkulasi *free-form*, anggaran/keuangan, analisis ad-hoc, pertukaran `.xlsx`. | Tracking operasional (CRM, Proyek, HR, Inventory), data relasional multi-tabel, aplikasi internal (*App Studio*), workflow tim. |
| **Struktur Data** | Berbasis sel bebas (*cell-based*). | Berbasis skema relasional & tipe kolom ketat (*multi-table record/field-based*). |
| **Visualisasi Kerja** | Tabel grid, Pivot Table, Chart. | Table, Board, Dashboard, Schema (ER), App Studio (Live Apps), Gantt, Calendar, Form. |
| **Automasi & Relasi** | Formula lintas sheet. | Relasi FK antar tabel (Lookup/Rollup), AI Field, Automation trigger-action, & Live App Studio. |

---

### 4.7 Tasks & Approvals

#### A. Tasks — 3 Scope: My Tasks, Issues (Triage & Reported) & Jira-Level Agile Projects
Modul terpadu yang menyatukan daftar kerja pribadi lintas modul (**My Tasks**), alur intake isu (**Triage & Reported by Me**), dan suite manajemen proyek Agile (**Projects**):
- **Scope 1 — My Tasks (Cross-Module Action Hub & UTC-Safe Date Engine):**
  - **Aggregasi & Two-Way Sync:** Tugas pribadi (*Personal To-Do*), pesan yang dikonversi dari **Chat**, *Action Items* dari **AI Meeting Minutes**, `@mention` checklist dari **Docs**, email yang dikonversi dari **Mail**, serta record yang di-assign ke user di **Base** (perubahan status/deadline tersinkronisasi dua arah).
  - **UTC-Safe ISO Date Engine:** Seluruh tanggal tugas dinormalisasi dalam format ISO `YYYY-MM-DD` tanpa pergeseran timezone (`Today / Upcoming / Overdue / Completed`) dengan preset cepat tanggal jatuh tempo (`Today`, `Tomorrow`, `+3d`, `End of Sprint`).
  - **Tampilan & Filter:** Mendukung **List View** dan **Board View**, filter waktu, serta filter sumber modul & prioritas di balik kontrol *Filter* (*progressive disclosure*).
- **Scope 2 — Issues (`Triage` & `Reported by Me` — Linear/Jira Intake Flow):**
  - **Dedicated `Triage` Intake Queue & Triage Governance:** Menampung laporan bug/request dari user internal, **General Triage (Auto-route)**, serta intake langsung dari **Chat** (`Report to Triage`) & **Mail**. Keputusan **Accept / Decline / Duplicate** dibatasi oleh **`canTriageProject`** (hanya Org Admin, Team Lead, atau anggota Team pemilik proyek; pengguna di luar tim pemilik melihat peninjauan dalam mode *Read-only* sambil tetap dapat melapor via `+ Report Issue`).
  - **Reported by Me & Provenance Audit Trail:** Pelapor dapat memantau status seluruh isu yang pernah diajukan beserta riwayat *provenance* & `activityLog` yang mencatat asal laporan dan setiap perubahan status triage.
- **Scope 3 — Projects (Opt-In Project Scope & Jira-Level Agile Suite):**
  - Daftar proyek di sidebar Tasks dan **TopBar Project Switcher** (misal: `WEB` *Website Redesign*, `Q4L` *Q4 Launch*, `ONB` *Team Onboarding*, `ENT` *Enterprise Pilot*) dengan **Team Filter** (`All Teams` / per `Team`), tombol **`+ New Project`**, serta dialog konfigurasi proyek (`ProjectDialog`) yang mengatur:
    - **Visibility (`company | team | private`):** Kontrol visibilitas via `canViewProject` & `canManageProject` (*Company* untuk seluruh anggota non-guest, *Team* untuk tim pemilik/anggota/admin, *Private* hanya untuk Lead & anggota terpilih tanpa bypass Admin non-member).
    - **Optional `defaultSpaceId`:** Space bawaan tempat file baru diarahkan saat membuat aset Workspace di dalam Project Scope aktif.
    - **Project-Level Copilot `instructions` / `description`:** Deskripsi & instruksi konteks proyek yang diinjeksikan ke Copilot saat Project Scope aktif.
    - **Optional `ownerTeamId?` & Archive/Restore:** Tetap **cross-functional** untuk assignee dari Team mana saja; proyek selesai dapat diarsipkan atau dipulihkan (*Archive / Restore*).
  - **Sequential Issue Keys & Issue Types:** Penomoran isu berurutan per proyek (misal `WEB-101`, `Q4L-201`) dengan tipe isu **`Epic`**, **`Story`**, **`Task`**, dan **`Bug`**.
  - **4 Tampilan Agile Terintegrasi:**
    1. **Active Sprint Board:** Papan Kanban 4 kolom (**To Do · In Progress · In Review · Done**) dengan header *Sprint Goal*, rentang tanggal sprint, total **Story Points**, progres penyelesaian, dan tombol **`Complete Sprint`**.
    2. **Backlog & Sprint Planning:** Pengelompokan *Active Sprint*, *Planned Sprints* (dengan tombol **`Start Sprint`**), dan *Product Backlog* plus aksi **`+ New Sprint`** serta pemindahan isu antar sprint.
    3. **List View:** Tabel padat berdensitas tinggi dengan filter tipe isu, prioritas, sprint, dan pencarian instan.
    4. **Epic Timeline / Roadmap:** Garis waktu visual multi-bulan tersegmentasi (*multi-month segmented timeline*) per **Epic** lengkap dengan rentang tanggal (`startDate` → `dueDate`), jumlah child issues, dan progres penyelesaian.
  - **Issue Detail Panel (Rich Inspector):** Panel detail di sisi kanan dengan dukungan **Subtasks** (checklist tambah & toggle progres), **Dependencies** (*Blocked-by* link ke Issue Key lain), **Comments Thread**, **Activity Log**, **Story Points**, **Labels**, **Reporter / Assignee**, relasi **Epic**, serta integrasi *time-blocking* ke **Calendar**.

#### B. Approvals (Dedicated Inbox di Atas Engine Form + Base + Org Chart)
- **UX Khusus Manager & Karyawan:** Menu **Approvals** dengan tab *Pending My Approval*, *Submitted by Me*, *CC'd to Me*, dan *All / Audit* (dievaluasi ketat oleh `canViewApproval` & `canDecideApproval`), dilengkapi modal **`Request Approval`** (`createApprovalRequest`) untuk membuat pengajuan baru dari template bawaan secara langsung.
- **Approval Workflow Engine:**
  - Definisi formulir pengajuan menggunakan engine **Forms** (contoh template bawaan: Cuti, Reimburse, Purchase Request, Akses Sistem, Document Sign-off).
  - Routing dinamis berbasis **Org Chart (Contacts)** (misal: *Direct Manager → Department Head → Finance*), mendukung *Sequential*, *Parallel (All/Any)*, *Conditional Routing* (misal: nominal > Rp 10 juta naik ke VP), dan *Delegation* saat approver sedang OOO.
  - **Interactive Message Cards:** Notifikasi persetujuan muncul di **Message** dengan tombol langsung *Approve / Reject / Request Revision* + catatan.
  - **Base-Backed Storage:** Semua riwayat pengajuan otomatis tersimpan di tabel **Base** departemen terkait untuk pelaporan, audit trail, dan ekspor ke Sheets.

---

### 4.8 Achilles AI Copilot & First-Class Agents (Built-in Cross-Suite AI)

#### A. Prinsip Arsitektur AI & Agents RBAC
1. **Permission-Aware RAG & Zero-Leak Guardrail (`serverRetrievalCheck` di web, `achilles-perm` di server):** Copilot & Agents hanya boleh mengambil konteks dari chat, dokumen, meeting, dan Base yang secara sah dapat diakses oleh user yang sedang bertanya (termasuk menghormati privasi personal `My Drive` tanpa bypass Admin) dan tidak bertanda `aiExcluded` (baik di level aset maupun folder). Jika user menanyakan aset di Private Space / Team Space tanpa izin atau aset rahasia `aiExcluded`, Copilot **wajib menolak tanpa membocorkan judul, angka, maupun sitasi**, dan mencatat peristiwa **`COPILOT_RETRIEVAL_BLOCKED`** (`outcome: BLOCKED`) ke Audit Log.
2. **First-Class Agents & 4 Visibility Scopes (`personal | team | organization | project`):**
   - Modul khusus **`Agents`** (serta direktori di **Contacts → AI Agents**) mengelola agen AI yang dapat dipanggil lintas modul via `@handle` di **Home** maupun `@mention` / Agent DM di **Chat**.
   - **Strict Personal Privacy (`canViewAgent` / `canManageAgent`):** Agent berstatus `personal` bersifat 100% privat bagi pemiliknya (`agent.ownerId === user.id`, tanpa bypass Org Admin); agent `team` terbatas untuk anggota `teamId` atau Admin; agent `organization` terbuka untuk seluruh anggota internal (ditolak untuk External Guest kecuali diundang eksplisit via saluran kolaborasi); agent `project` mengikuti `canViewProject`.
   - **Channel Intersection Guardrail (`checkAgentChannelCompatibility`):** Menambahkan atau menyebut `@agent` di sebuah Channel/DM memvalidasi apakah Agent kompatibel dengan daftar `memberIds` channel agar tidak terjadi kebocoran konteks antar tim atau ke **External Guest**.
3. **Fail-Closed Per-User & Project-Scoped Sessions (`canViewCopilotSession`):** Setiap thread Copilot wajib memiliki `ownerId` eksplisit dan opsional `projectId` (mengikuti **Opt-In Project Scope** aktif serta memakai project `instructions` / `description`). Sesi tanpa `ownerId` yang cocok tidak pernah ditampilkan atau dibagikan lintas pengguna.
4. **Traceable & RBAC-Filtered Citations (`filterCitations`):** Setiap jawaban Copilot memvalidasi ulang seluruh kandidat sitasi lintas modul (**Workspace**, **Tasks**, **Chat**, **Mail**, **Approvals**, **Meetings**) terhadap izin pengguna aktif dan Project Scope sebelum ditampilkan sebagai tautan sumber yang bisa diklik.
5. **Human-in-the-Loop untuk Aksi Mutasi:** Copilot & Agents dapat mengusulkan aksi (mengirim pesan, membuat event kalender dengan lokasi/peserta sesuai izin, mengubah data Base, membuat task), namun aksi tulis/kirim wajib mendapat konfirmasi user (*preview & confirm*) kecuali diizinkan secara eksplisit dalam *Base Automation*.
6. **Model Agnostic & Privacy-First:** Arsitektur LLM terabstraksi sehingga mendukung cloud LLM, **BYOK (Bring Your Own Key)**, maupun **Self-Hosted / Private LLM** untuk enterprise, dengan jaminan *zero training on customer data*.

#### B. Kapabilitas & Interaksi AI Copilot & Agents
| Area | Kapabilitas Utama |
| :--- | :--- |
| **Agents Module (`Agents` & `Contacts → AI Agents`)** | Direktori agen lintas scope (**Personal**, **Team**, **Organization**, **Project**), **Playground** uji coba interaktif, **Studio Builder** (`AgentDialog` dengan pemilihan model, system prompt, scope, & knowledge bases yang difilter RBAC), serta **Agent Audit Log**. |
| **Global Copilot (Home Inline & Floating Dock / Side Panel)** | Di **Home**, tampil sebagai pengalaman *2-state agentic-first* (Overview ↔ Full-Height Conversation) dengan **Selector `@Agent`** langsung di composer; di modul lain tampil sebagai **viewport-centered floating glass widget** terhadap `<main>` yang dapat di-**Dock ke Right Sidebar** kapan saja via `Cmd/Ctrl + J`. Dilengkapi **Multi-Session Chat History** per user & Project Scope (`+ New chat`, hapus sesi), pencarian semantik, perbandingan dokumen, dan *daily briefing*. |
| **Message** | `@mention` agen di Channel/DM (dengan validasi `checkAgentChannelCompatibility`), **Agent DM** langsung, ringkas group chat/thread yang belum dibaca, bantu *draft & polish* balasan, terjemahan real-time, dan ekstrak *action items*. |
| **Meetings** | Live transcription & diarization; **AI Meeting Minutes** otomatis (ringkasan, keputusan, *action items* + PIC); Q&A terhadap rekaman rapat (*"Apa keberatan tim Finance soal budget tadi?"*). |
| **Calendar** | *Smart Scheduling* berbasis bahasa natural (*"Jadwalkan 45 menit minggu ini dengan tim Desain & PM"*); **Pre-Meeting Brief** (otomatis merangkum dokumen, Base, dan chat terkait peserta sebelum rapat dimulai). |
| **Docs** | Generate draft dari prompt atau dari *Meeting Minutes*; rewrite (lebih formal/ringkas); expand; translate; proofread; ekstrak poin kunci atau tabel. |
| **Sheets** | *Natural Language to Formula* (tulis rumus kompleks dari deskripsi); analisis data & deteksi anomali; auto-generate chart & pivot; *data cleaning*. |
| **Slides** | Generate kerangka & draft slide deck langsung dari sebuah **Docs** atau prompt; saran layout dan ringkasan *speaker notes*. |
| **Forms** | Generate pertanyaan survei/form lengkap beserta *branching logic* dari deskripsi singkat; ringkasan sentimen & tema utama dari jawaban teks bebas. |
| **Base** | *Prompt-to-Base* & **App Studio Prompt AI** (buat struktur tabel relasional dan aplikasi internal *live CRUD* seperti Client Portal/Delivery Pipeline/KPI Tracker/Intake Hub dari instruksi natural); **AI Field** (auto-klasifikasi, ekstraksi entitas, ringkasan, terjemahan per baris secara massal); buat *Automation Rule* dengan bahasa natural; Q&A analitik di Dashboard. |

---

### 4.9 Enterprise Admin Console, Security & Compliance
Disusun mengikuti standar industri SaaS & Enterprise (*SOC 2 / ISO 27001 readiness*):

- **Organization (`Teams & Spaces` & Space Governance Policy):** Kelola **Teams** (`@handle`, Team Lead, anggota, opsi *Auto-create linked Space in Workspace*) dan **Workspace Spaces** (`Company | Team | Private`, `defaultAccess`, dan jumlah Private Space), lengkap dengan panel **Workspace Governance Policy** (`SpaceCreationPolicy`: *Admins Only*, *Admins & Team Leads*, atau *All Members*) serta indikator status guardrail RAG AI Copilot.
- **Identity, RBAC Console Guard & 5-Persona Live Preview:** SSO (SAML 2.0 / OIDC), SCIM 2.0 auto-provisioning/deprovisioning dari IdP (Okta, Entra ID, Google Identity), sinkronisasi Org Chart, dan *Session Management*. Hanya **Org Admin (`owner | admin`)** yang dapat melihat dan mengakses **Admin Console** (`canAccessAdminConsole`); pada prototipe web tersedia **Live Persona Switcher (5 Persona)** di menu profil untuk menguji real-time perbedaan perilaku:
  1. **Org Admin (`owner`)** — Akses Admin Console & seluruh Team/Company Spaces, tetapi tetap **tidak** menembus `My Drive` personal orang lain atau Private Space tanpa keanggotaan eksplisit.
  2. **Team Lead · Eng (`member`)** — Mengelola anggota tim & Space Engineering tanpa akses Admin Console.
  3. **Team Lead · Finance (`member`)** — Mengelola Finance + anggota eksplisit di *Private Executive Space*.
  4. **Member · Eng (`member`)** — Akses standar Engineering (tanpa Admin Console, tanpa Finance Space, tanpa Private Exec Space).
  5. **External Guest (`guest`)** — Isolasi penuh lintas modul (hanya Shared Collaborators, group chat berbadge `External Guest`, file dibagikan eksplisit, proyek terundang, tanpa akses `rooms` maupun Free/Busy internal).
- **Access Control (Hybrid RBAC & ABAC):** Role organisasi (`owner | admin | member | guest`) dipadukan dengan aturan atribut Space/Team/Project/AI (`defaultAccess`, `managerIds`, `memberIds`, `aiExcluded`, `ownerId`, `recipientId`), kebijakan akses eksternal per departemen/grup.
- **Data Security & DLP (Data Loss Prevention):**
  - Enkripsi *in-transit* (TLS 1.3) dan *at-rest* (AES-256).
  - *Dynamic Watermarking* (nama & email user) pada layar Docs/Sheets/Slides/Base/Meetings.
  - Kontrol pencegahan kebocoran: blokir download/print/copy-paste untuk dokumen sensitif, batasan sharing eksternal (hanya domain terpercaya / whitelist).
  - *Data Retention & Legal Hold* (kebijakan penyimpanan pesan, file, dan rekaman meeting).
- **Audit Logs & Monitoring:** Pencatatan lengkap & dapat diekspor (SIEM-ready: JSON/CSV/Webhook) untuk aktivitas login, perubahan permission, akses/download file sensitif, ekspor data, perubahan admin, serta **AI Prompt/Access Audit Log** (termasuk `COPILOT_RETRIEVAL_BLOCKED`).
- **AI & Agents Governance Console (`AI & Agents`):**
  - Toggle aktif/nonaktif AI per modul atau per departemen, serta kontrol pembuatan/visibilitas **AI Agents** (*Organization / Team / Project / Personal*).
  - Penandaan folder/Base/channel sebagai **"AI-Excluded / Confidential"** agar tidak diindeks oleh RAG Copilot maupun Agents.
  - Konfigurasi model provider (Managed Cloud / BYOK / Private Endpoint) serta kuota/token budget per user atau departemen.

---

### 4.10 Email (Future Scope — Phase Akhir)
Modul Email untuk backend produksi penuh (deliverability, SMTP/JMAP/IMAP) dijadwalkan pada fase akhir, sementara prototipe web sudah memvalidasi UX inbox terintegrasi dengan isolasi mailbox per pengguna (`canViewEmail` berbasis `ownerId`/alamat email) dan saran penerima compose yang ter-scope bagi tamu eksternal (`getCollaboratorIdsForGuest`).

- **Persiapan Arsitektur Sejak Awal (Low-Cost Hooks):**
  - Model identitas di **Contacts** menyimpan alamat email utama & alias.
  - Notification service memisahkan *transactional email* (undangan, reset password, alert) dari *native mailbox*.
  - Desain *Unified Search*, **My Tasks** (`convertEmailToTask`), **Chat** (`shareEmailToChat`), dan *AI Copilot RAG* bersifat modular agar sumber data `Email` langsung terhubung mulus ke mesin produksi nanti.
- **Strategi Bertahap saat Dieksekusi Nanti:**
  1. *Tahap 1 (Email Client & Integration):* Integrasi OAuth Gmail & Microsoft 365 / IMAP-SMTP di dalam Achilles sehingga user bisa membaca, membalas, mengubah email jadi Task/Base, dan memakai AI Copilot di email tanpa Achilles harus menjadi mail server dulu.
  2. *Tahap 2 (Native Achilles Mail):* Layanan custom domain email penuh dengan anti-spam, DLP email, dan keamanan enterprise.

---

## 5. Cross-Module Integration Matrix ("The Achilles Glue")

Kekuatan Achilles bukan hanya kelengkapan modul, melainkan alur mulus antar modul:

| Alur Kerja (*User Journey*) | Modul Terlibat | Perilaku Sistem |
| :--- | :--- | :--- |
| **Chat → Dokumen/Base Kolaboratif** | Message → Workspace Hub | Klik `+ Create Doc/Base` di grup chat → file otomatis dibuat, link preview muncul di chat, dan semua anggota grup otomatis mendapat akses *Editor*. |
| **Jadwal → Rapat → Eksekusi** | Calendar → Meetings → AI Copilot → My Tasks / Base | Event Calendar memicu Meeting → AI menghasilkan *Meeting Minutes* & *Action Items* → 1 klik mendorong *Action Items* ke **My Tasks** PIC dan tabel proyek di **Base**. |
| **Pengumpulan Data → Operasional** | Forms → Base → Message / Approvals | Responden mengisi Form publik/internal → data langsung masuk ke backing table **Base** → memicu *Automation* mengirim notifikasi atau *Approval Card* ke **Message**. |
| **Dokumen Hidup (*Living Docs*)** | Base / Sheets → Docs / Slides | Chart atau View dari Base & Sheets di-embed langsung ke Docs/Slides dan otomatis merefleksikan data terbaru. |
| **Approval Berbasis Struktur Org** | Approvals → Contacts → Message → Base | Karyawan ajukan cuti/reimburse → sistem membaca atasan dari **Contacts** → kirim kartu *Approve/Reject* ke **Message** → hasil tercatat di **Base** HR/Finance. |
| **Komentar & Mention Terpadu** | Docs/Sheets/Slides/Base → Inbox & Message | `@mention` atau balasan komentar di file Workspace muncul di Notification Center dan dapat langsung dibalas (opsional via bot notifikasi di Message). |

---

## 6. Non-Functional Requirements (NFR)

- **Performance & Real-time Latency:**
  - Pengiriman pesan di Message: `< 150ms` (p95) dalam region yang sama.
  - Sinkronisasi kolaborasi real-time (CRDT) di Docs/Sheets/Slides/Base: `< 200ms` dengan *conflict-free offline/reconnect merge*.
  - Global Search (`Cmd+K`): hasil awal tampil `< 300ms`.
  - Cold load Web App: teroptimasi dengan *code-splitting* per modul (user yang hanya membuka Message tidak perlu mengunduh bundle Sheets/Slides).
- **Reliability & Availability:** Target SLA 99.9% (Enterprise: 99.95%), *automated point-in-time recovery* untuk database, serta *graceful degradation* jika layanan AI sedang tidak tersedia (fitur inti tetap berjalan 100% normal).
- **Scalability:** Mendukung organisasi dari 5 user hingga 50.000+ user per tenant; Base mampu menangani puluhan ribu hingga ratusan ribu baris per tabel dengan *virtual scrolling* dan *server-side pagination/filtering*.
- **Browser & Localization:** Mendukung versi stabil terbaru Chrome, Edge, Firefox, Safari; mendukung multibahasa UI sejak awal (i18n: Bahasa Indonesia & Bahasa Inggris).

---

## 7. Technical Strategy & Clean-Room Architecture (Vite + React + Rust)

### 7.1 Prinsip Arsitektur: Rust-First, Lightweight & Clean-Room Build
Agar Achilles benar-benar **ringan (*low memory footprint*), cepat, menyatu di satu data model, dan bebas beban lisensi komersial/AGPL**, strategi pembangunan mengikuti 3 aturan utama:
1. **Rust Modular Monolith (Single/Minimal Binary):** Seluruh layanan inti (Auth, Org/Contacts, Permission Engine, Message, Calendar, Drive/Wiki, Base/Forms, Tasks/Approvals, CRDT Sync, Search, AI Orchestrator) dibangun dalam **Rust Workspace** modular (`achilles-core`, `achilles-msg`, `achilles-base`, `achilles-office`, `achilles-ai`, dst.). Dapat dideploy sebagai 1 binary ringan untuk internal/self-hosted kecil, atau dipecah per service saat skala enterprise.
2. **Clean-Room Inspiration (Tiru Pola, Optimasi Sendiri):** Mempelajari desain UX, struktur database, dan arsitektur terbaik dari Lark, Google Workspace, serta proyek OSS unggulan, lalu menulis implementasi bersih dan lebih efisien di **Rust + React** (tanpa menyalin kode berlisensi AGPL/SUL).
3. **Hanya Primitif Permissive (MIT / Apache-2.0):** Menghindari *heavy multi-language sidecars* (seperti LibreOffice/Collabora, Elasticsearch, atau JVM services) dan hanya memanfaatkan *lightweight Rust crates* / *React libraries* berlisensi permisif untuk primitif fundamental.

### 7.2 Blueprint Stack Native (Vite + React + Rust)

| Komponen / Modul | Strategi Build & Primitif Permissive (MIT / Apache-2.0) | Catatan Optimasi Ringan |
| :--- | :--- | :--- |
| **Frontend Core** | **Vite + React + TypeScript** (strict *code-splitting* per modul, TanStack Query/Virtual, Zustand) | User yang hanya membuka Message tidak mengunduh bundle Sheets/Slides/Base. |
| **Backend Core (Rust)** | **Axum**, **Tokio**, **SQLx**, WebSockets (`RealtimeBus` `tokio::broadcast` + durable PG `outbox_events` single-node; **NATS Apache-2.0 / Valkey BSD-3** untuk multi-node cluster) | RAM sangat rendah, throughput real-time tinggi, nol Redis/broker di W1, dan sangat mudah dipaketkan untuk *Self-Host*. |
| **Centralized Permission (ReBAC)** | **Custom ReBAC/RBAC Engine di Rust + PostgreSQL (`achilles-perm`)** (meniru model Google Zanzibar / OpenFGA) | Interface `check`/`list_objects` + skema tuple final sejak W1 (evaluator flat W1 → hierarkis W4 tanpa ubah caller); satu mesin permission untuk seluruh modul & AI RAG. |
| **Real-time CRDT Sync** | **`yrs` (Y-Rust, MIT)** di backend + **Yjs (MIT)** di React | Sinkronisasi kolaboratif real-time untuk Docs, Slides, dan metadata Base dalam 1 proses Rust. |
| **Docs Editor** | **Custom Block Editor di atas ProseMirror / Tiptap Core (MIT)** | Fitur Comments, Suggestion Mode, Slash Embed (Base/Sheets), dan AI Inline dibangun native agar bebas *vendor lock-in* Tiptap Pro. |
| **Sheets Engine *(W4)*** | **`IronCalc` (Pure Rust + WASM, MIT/Apache-2.0)** + Custom React Canvas Grid | Formula engine kompatibel Excel & import/export `.xlsx` berjalan **native di Rust & WASM** (jauh lebih ringan dan bebas biaya lisensi komersial dibanding Univer Pro / ONLYOFFICE). |
| **Slides Editor *(W4)*** | **Custom React Canvas Engine** (HTML5 Canvas / SVG / Konva MIT) + Rust `.pptx` import/export (PDF lewat print browser) | Kontrol penuh untuk *live embed* chart dari Base/Sheets dan *AI Slide Generator*. |
| **Base, Forms & Flow Engine** | **100% Custom Clean-Room di Rust + PostgreSQL** (`achilles-base` + `achilles-flow`: skema dinamis + JSONB/typed columns + virtual grid React) | Satu engine penyimpanan untuk Forms & Base, serta satu engine workflow (`achilles-flow`) untuk Automation & Approvals — nol duplikasi data/mesin. |
| **Search & AI Copilot (RAG & Agents)** | **`SearchBackend` trait** (PG FTS di W5 → **`Tantivy` MIT** di W7) + **PostgreSQL `pgvector`** + **`Rig` (`0xPlaygrounds/rig`, Pure Rust LLM/Agent Framework, MIT)** | W5 bebas infra search tambahan; W7 naik mulus ke `Tantivy + pgvector` & `Rig` (20+ provider LLM: Cloud, BYOK, Ollama/Private LLM) tanpa Elasticsearch/Vector DB terpisah. |
| **Meetings (WebRTC — W3)** | **Decoupled Media Plane (`MediaPlane` trait):**<br>• *Pragmatis Ringan (Rekomendasi):* **`LiveKit` (Apache-2.0)** khusus *media plane* (SFU/recording ke `blobs`), signaling & izin dikuasai Rust.<br>• *Pure Rust R&D:* SFU ringan berbasis **`str0m` / `webrtc-rs`** (MIT/Apache-2.0). | Diisolasi lewat trait `MediaPlane` (semula Track M, kini W3 bersama Calendar); memancarkan `meeting.recording_ready` untuk dikonsumsi AI Minutes di W7. |
| **Email *(Track E — On-Hold)*** | **3 Hook W1** (`MailTransport::LogOnly`, `user_emails`, `blobs`) → **AWS SES** (`ap-southeast-3` Jakarta / `ap-southeast-1` Singapore) + SNS/SQS + **`mail-parser` (MIT/Apache-2.0)**; opsi **BYOC** (Gmail/IMAP) & **Stalwart** (on-prem single-tenant) | Login W1 cukup email `invite_only` tanpa verifikasi; verifikasi & custom-domain Mail bisa diaktifkan kapan saja dengan nol refactor dan bebas urus port 25/AGPL. |
| **Storage** | **PostgreSQL** + **S3-compatible Object Storage** (Local FS / **SeaweedFS Apache-2.0** / AWS S3 / Cloudflare R2) | Bebas risiko lisensi MinIO AGPL; mendukung deployment minimalis 1 server hingga multi-region enterprise. |

### 7.3 Peta Referensi ATM (*Amati – Tiru – Modifikasi*) per Modul
Prinsip **ATM** 100% aman secara hukum selama membedakan 2 kategori:
- **Pakai / Adaptasi Langsung (MIT / Apache-2.0 / BSD-3):** Crate/library permisif yang aman dipakai langsung atau dimodifikasi dengan atribusi.
- **ATM Konsep & Arsitektur Saja (AGPL / GPL / SUL / Proprietary):** Amati UX, data model, & alur kerjanya, lalu bangun ulang bersih (*clean-room*) di Rust + React tanpa menyalin *source code*.

| Modul Achilles | Referensi Open-Source / Produk Terbaik | Lisensi (2026) | Cara ATM (Apa yang Diamati / Dipakai & Dimodifikasi) |
| :--- | :--- | :--- | :--- |
| **Message (Chat Engine)** | • **Lark** & **Slack Connect** *(pola produk)*<br>• **Telegram / Zulip** (`zulip/zulip`)<br>• **Centrifugo** (`centrifugal/centrifugo`)<br>• **Mattermost** (`mattermost/mattermost`) / **VoceChat** | • Proprietary *(ATM konsep)*<br>• Apache-2.0 (Zulip)<br>• Apache-2.0 (Centrifugo)<br>• AGPL-3.0 / Mixed *(ATM saja)* | ATM model *External Contacts* (Lark), *Connected Cross-Org Channel* (Slack Connect), monotonic `seq`/catch-up (Telegram/Zulip), dan WS fan-out/edge scaling (Centrifugo) → implementasi bersih native Rust (**Axum WS + Postgres + No E2EE**) + *Rich Cards*, *Urgent/Buzz*, & *AI Summary*. |
| **Contacts & Permissions** | • **OpenFGA** (`openfga/openfga`) | • Apache-2.0 | ATM model *Zanzibar ReBAC* (tuple hubungan user-grup-aset + userset) → implementasi ringan di Rust + Postgres (`achilles-perm`) yang langsung terhubung ke Org Chart & filter ACL AI RAG. |
| **Calendar** | • **Schedule-X** (`schedule-x/schedule-x`)<br>• **Cal.diy** (`calcom/cal.diy`) | • MIT (core)<br>• MIT | **Pakai/modifikasi** UI kalender React dari Schedule-X + ATM logika *Free/Busy availability* & timezone dari Cal.diy → modifikasi tambah *Resource/Room Booking* & *AI Smart Scheduling*. |
| **Meetings *(W3)*** | • **LiveKit** (`livekit/livekit`)<br>• **str0m** (`algesten/str0m`) | • Apache-2.0<br>• MIT/Apache-2.0 | Pakai/ATM pola SFU, recording (`egress`), & media plane LiveKit (atau bangun pure-Rust via `str0m`) → emit `meeting.recording_ready` untuk *AI Transcript & Minutes → My Tasks/Base* di W7. |
| **Drive & Wiki** | • **AFFiNE** (`toeverything/AFFiNE`) | • MIT (Client) / MPL-2.0 (CE) | ATM arsitektur **React + Rust CRDT (`y-octo`)** & pohon navigasi Wiki/Workspace → modifikasi tambah *Shared Drives* & *Google Workspace-style Guest Sharing*. |
| **Docs** | • **Tiptap Core** (`ueberdosis/tiptap`)<br>• **Yjs / `yrs`** (`y-crdt/y-crdt`) | • MIT<br>• MIT | **Pakai langsung** sebagai fondasi editor + CRDT Rust → bangun sendiri *Comments*, *Suggestion Mode*, *Live Embed Base/Sheets*, & *AI Writing Assist*. |
| **Sheets *(W4)*** | • **IronCalc** (`ironcalc/IronCalc`)<br>• **Grist** (`gristlabs/grist-core`) | • MIT/Apache-2.0<br>• Apache-2.0 | **Pakai langsung** `IronCalc` (Pure Rust + WASM + `.xlsx`) + ATM pola relasi/ACL dari Grist → bangun custom React Canvas Grid + *AI Formula/Analytics*. |
| **Slides *(W4)*** | • **PPTist** (`pipipi-pikachu/PPTist`) | • AGPL-3.0 *(ATM konsep saja!)* | ATM desain fitur web PowerPoint paling lengkap (canvas element, alignment, presenter mode, `.pptx` export, AI PPT) → bangun ulang bersih di **React + Canvas + Rust**. |
| **Forms** | • **Formbricks** (`formbricks/formbricks`)<br>• **HeyForm** (`heyform/heyform`)<br>• **SurveyJS** (JSON schema) | • AGPL-3.0 *(ATM saja)*<br>• AGPL-3.0 *(ATM saja)*<br>• MIT | ATM UX *form builder*, *conditional branching*, & *summary chart* → modifikasi besar: satukan *backing storage* langsung ke engine **Base** Achilles. |
| **Base & Flow** | • **Baserow** (`baserow/baserow`)<br>• **Teable** (`teableio/teable`)<br>• **Activepieces** (`activepieces/activepieces`) | • MIT (core)<br>• AGPL-3.0 *(ATM saja)*<br>• MIT (core) | ATM dynamic PostgreSQL table (Baserow), UX *Lark Base* & virtual grid (Teable), serta engine *trigger-action workflow* (Activepieces) → bangun native di Rust (`achilles-base` + `achilles-flow`) + **Approvals** & **AI Field**. |
| **AI Copilot & RAG** | • **Rig** (`0xPlaygrounds/rig`)<br>• **Onyx** (`onyx-dot-app/onyx`)<br>• **Dify** (`langgenius/dify`) | • MIT (Pure Rust)<br>• MIT (core)<br>• Mod. Apache-2.0 | **Pakai langsung `Rig`** di Rust backend + ATM pola *Hybrid Search & Citations* (Onyx) & *RAG ingestion* (Dify) → modifikasi dengan *Strict Permission-Aware ACL* + *BYOK/Private LLM*. |
| **Email *(Track E — On-Hold)*** | • **AWS SES** + **`mail-parser`** (`stalwartlabs/mail-parser`)<br>• **Stalwart** (`stalwartlabs/stalwart`) | • Managed Cloud + MIT/Apache-2.0<br>• AGPL-3.0 / SEL *(on-prem / referensi)* | **Default Cloud:** AWS SES (Jakarta/Singapore) + `mail-parser` (MIT/Apache-2.0) untuk kirim/terima domain sendiri tanpa AGPL & tanpa operasi port 25. **Opsi On-Prem/BYOC:** Gmail API/IMAP atau sidecar **Stalwart** (single-tenant; multi-tenant butuh lisensi komersial). |

---

## 8. Suggested Phased Roadmap (High-Level)

### 8.1 Web Prototype Milestones (UX & RBAC Validation)
- **Phase 1–13 (Completed):** Core 10-module workspace shell (`Home`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Workspace`, `Tasks`, `Approvals`, `Contacts`, `Admin`), 3-Pillar Org Model (`Teams`, `Spaces`, `Projects`), Agile Sprints & Triage, Base Multi-Table + Schema ER + App Studio, 2-State Agentic-First Home, Global TopBar History (`Alt+←`/`Alt+→`), and Live Workspace Card Thumbnail Previews.
- **Phase 14 — Opt-In Project Scope & Enterprise Per-Persona RBAC Hardening (Completed):** Global TopBar Project Switcher (`All Projects` vs scoped project), project visibility (`company | team | private`), `defaultSpaceId` & project Copilot context, multi-project `projectIds[]` linking, strict personal `My Drive` privacy (zero Admin bypass), fail-closed Notifications & Copilot sessions, per-user Chat unread tracking (`unreadByUser`), Calendar Free/Busy teammate masking, and full **External Guest** isolation across all modules (5-persona live preview).
- **Phase 15 — First-Class `Agents` Module & Sub-View RBAC Hardening (Completed):** Modul **Agents** (`Personal | Team | Organization | Project`), **Contacts → AI Agents**, selector `@agent` di **Home**, `@mention` & Agent DM di **Chat** dengan `checkAgentChannelCompatibility`, modal **`Request Approval`**, proteksi rute **Admin Console** (`canAccessAdminConsole`), serta penegakan read-only & anti-leak lintas aset pada `DocView`, `SheetView`, `SlideView`, `FormView`, `BaseView`, `Meetings`, dan `Mail`.
- **Phase 16 — Calendar Meeting Room Booking (Completed):** Alur reservasi ruang rapat fisik terintegrasi lengkap dengan deteksi konflik kapasitas, fasilitas ruangan, dan otorisasi booking internal.

### 8.2 Production Backend Execution Roadmap: 8 Core Waves + 2 Independent Tracks (Rust + PostgreSQL)
Untuk menghindari tumpang tindih kepemilikan crate, *forward dependency*, dan *rework* lintas fase, eksekusi backend produksi dipisah menjadi **8 Wave Inti berurutan (*Core Spine*)** dan **2 Track Independen** yang bisa di-hold atau dikerjakan paralel kapan saja.

#### A. 8 Core Waves (*Core Spine*)

| Wave | Kepemilikan Crate | Cakupan Utama | Exit Criteria (Deliverable Nyata) |
| :--- | :--- | :--- | :--- |
| **W1 — Foundation & Chat MVP** | `core`, `db`, `auth`, `perm`, `contacts`, `realtime`, `message`, `blobs`, `audit`, `server` | Auth `invite_only` (`argon2id`, opaque session cookie, `user_emails`, rate limit), Org, Teams (`auto_space` flag), Contacts (internal, `manager_id`, external request/accept/block), Admin minimal (invite/deactivate/team), **Chat Engine** (`channel`/`dm`/`ext_dm`, Axum WS + PG `seq/resync`, `RealtimeBus` + `outbox_events` post-commit, kolom `thread_root_id`/`kind`/`payload`), `blobs` S3 presigned, `audit_log` append-only, `perm` interface + tuple userset final (flat evaluator), `PolicyGate` no-op, + **3 hook Email**. | Tim internal pindah chat harian ke Achilles, admin bisa invite user, klien eksternal chat via `ext_dm`, kirim file S3, reconnect WS tanpa pesan hilang, single binary & `docker-compose` hijau. |
| **W2 — Chat, Notifications & Directory** | `notify` (+ perluasan `message` & `contacts`) | **Directory profile** (*Department Tree*, jabatan, zona waktu & jam kerja, *User Groups* sesuai §4.2), Chat polish (`message_reactions`, threads, pins, Urgent/Buzz, ext group, framework interactive card + `CardHandler`, role grup, arsip, dissolve, riwayat untuk anggota baru, quote reply), Notification Center, resend invite. | Komunikasi asinkron harian penuh di Achilles: thread, reaction, notifikasi real-time, profil & struktur organisasi. |
| **W3 — Calendar, Meetings & Calls** | `calendar`, `meetings` (+ perluasan `db`: outbox routing & `scheduled_jobs`, dan `message`: hook siklus call) | **Calendar** (Personal/Team/Room, RRULE subset, Free/Busy masking, Room Booking anti-bentrok, RSVP, reminder, field generik `conference`), **Meetings** (`MediaPlane` + LiveKit, join token, lobby, host controls, screen share), **Calls** (dering 1:1 & grup kecil, missed call, multi-device, lintas org), rekaman opsional → `meeting.recording_ready`. | Rapat & panggilan internal pindah ke Achilles: jadwal, undangan, booking ruang, video call, dan call dari chat. |
| **W4 — Workspace: Drive, Docs, Sheets & Slides** | `workspace`, `crdt`, `docs`, `doc-codec`, `office` | Upgrade evaluator internal `achilles-perm` ke hierarkis (`team → space → asset`, tanpa ubah caller W1–W3), **Drive & Flat Spaces** (`company`/`team`/`private`), My Drive privacy, Trash, sharing & guest links, upload & kuota, `auto_space` (dibuat bersama Team + backfill), **Docs** (`Tiptap` + `Yjs` di browser, `yrs` CRDT di server, comments/mentions), codec dokumen Rust bersama (`achilles-doc-codec`, native di server dan WebAssembly di browser), Chat `+ Create Doc`, **Sheets** (`IronCalc` Rust/WASM + Canvas Grid), **Slides** (Canvas), import/export `.docx`/`.xlsx`/`.pptx`. Base & Forms tetap di W6. | Handbook, spec, anggaran & deck hidup di Workspace, edit kolaboratif tanpa konflik, guest terisolasi penuh. |
| **W5 — Tasks, Search & Home** | `tasks`, `search` (PG FTS), `home` | **Tasks** (`achilles-tasks`: My Tasks via `TaskSource`, Triage, Agile Projects + `default_space_id` divalidasi via `SpaceDirectory`), `asset_project_links` & checklist Docs → `TaskSource`, Search v1 (PG FTS via `SearchBackend`, termasuk aset Workspace & teks Docs), Home Overview (komposisi Chat, Calendar, Meetings, Tasks, Workspace). | Standup & operasional harian jalan penuh: cari pesan, event & dokumen, sprint board & triage, aset proyek tertaut ke Project Scope, Home menampilkan hari ini. |
| **W6 — Base & Flow** | `base`, `flow` | **Base** dynamic schema, relations/rollups, view inti (**Grid, Kanban, Calendar**) + API `aggregate(...)` tetap, **Forms** (termasuk public submission di atas Base), **1 engine workflow (`achilles-flow`)** untuk Automation + **Approvals** (org-chart routing, delegasi OOO Calendar, interactive card di Chat via `CardHandler`, arsip Base). *(Gantt read-only & Dashboard dasar bisa jalan paralel non-blocking).* | Pengajuan cuti/reimburse via Approvals dengan card di Chat, form publik masuk ke Base, automasi notifikasi jalan. |
| **W7 — AI-Native & Base Advanced** | `ai`, `base-apps`, backend `Tantivy` + `pgvector` di `search` | `Rig` LLM router + BYOK dasar, permission-aware RAG (`perm.list_objects`), **AI Copilot & First-Class Agents** (`@mention` Chat, Docs assist), **AI Field** (`FieldComputer` plugin), **App Studio**, Gantt interaktif & custom Dashboard widget, konsumen event `meeting.recording_ready` untuk STT & AI Minutes → Tasks/Base. | Copilot menjawab lintas Chat/Docs/Base/Tasks dengan 0 kebocoran ACL (lulus uji guest/non-member), `@Agent` aktif, AI Minutes otomatis jadi task bila rekaman meeting W3 aktif. |
| **W8 — Enterprise & Scale** | `policy` + ekstensi `auth` & `audit` | Full **Admin Console** (SSO SAML/OIDC, SCIM/HRIS sync, DLP & Dynamic Watermark via `PolicyGate`, SIEM Audit exporter, AI Governance), scale-out `EventBus`/`RealtimeBus` ke **NATS (Apache-2.0)**, paket HA cluster. | Siap pilot enterprise (SSO/SCIM/DLP/SIEM) dan deployment multi-node. |

#### B. 2 Independent Tracks (*Decoupled / On-Hold* — Aktifkan Kapan Saja)

| Track | Crate | Syarat Minimal | Cakupan |
| :--- | :--- | :--- | :--- |
| **Track E — Email** | `mail` | Setelah **W1** | **Tahap A (Transaksional):** Aktifkan `MailTransport::AwsSes` (Jakarta/Singapore) + `email_verification = required` saat butuh *open signup* / reset password mandiri.<br>**Tahap B (Full Mail):** Custom domain send/receive (`AWS SES → S3 blobs → SNS/SQS → mail-parser`) + Mail UI, atau konektor BYOC (Gmail/IMAP) / Stalwart untuk self-host on-prem. |
| **Track O — Office embeds** | `office` | Setelah **W6** | *Living embed* Base view & Sheets chart di Docs/Slides (Sheets & Slides sendiri pindah ke W4 pada v1.8). |

#### C. Aturan Dependency & Anti-Rework Lintas Wave
- **Wave yang Ditutup Tidak Menerima Baris Baru:** Wave selesai saat semua fitur non-opsionalnya `Released` atau `Killed`; tindak lanjut masuk ke wave yang sedang aktif. Track M (Meetings) dilebur ke W3 pada v1.7 karena Calendar dan Meetings saling bergantung. Pada v1.8 W4 dan W5 ditukar atas keputusan owner (Workspace sebelum Tasks, dengan Sheets & Slides dari Track O masuk W4, Base & Forms tetap W6); tautan aset ke Project dan sinkronisasi checklist Docs ikut W5 bersama Tasks sehingga arah dependency tetap satu arah (`achilles-tasks` → `achilles-workspace`).
- **Strict Dependency Direction:** Wave N hanya boleh bergantung pada Wave `< N`; Track boleh bergantung pada Wave yang sudah selesai, namun **Wave tidak pernah boleh bergantung pada Track**.
- **External Guest Isolation sebagai Release Gate:** Isolasi guest bukan satu wave terpisah — setiap Wave dan Track wajib lulus *guest permission test matrix* untuk modulnya sebelum dinyatakan selesai.
- **Stable Contracts sejak W1:** `PermissionService` (`check`/`list_objects` + subject `user | guest | bot | agent`), `PolicyGate` (no-op di W1), `audit_log` append-only, `outbox_events` post-commit, dan registry traits (`CardHandler`, `TaskSource`, `NotificationSource`, `SearchBackend`, `FieldComputer`, `ContentProvider`) memastikan penambahan modul baru selalu bersifat *additive* tanpa membuka ulang kode wave sebelumnya.

---

## 9. Success Metrics (KPIs) & Key Risks

### 9.1 Indikator Keberhasilan Produk
- **Adoption & Stickiness:** Rasio DAU/MAU > 70% pada organisasi aktif; rata-rata user aktif di minimal 3 modul per minggu.
- **Cross-Module Synergy:** Persentase *Meeting* yang menghasilkan *AI Minutes* & *Action Items* yang dieksekusi di Tasks/Base; persentase *Form* yang dilanjutkan ke *Base/Dashboard*.
- **AI Copilot Utility:** Tingkat adopsi fitur AI per user aktif mingguan (*Weekly AI Active Users*) dan rasio penerimaan output AI (*accept/insert rate*).
- **Efficiency & Enterprise Reliability:** Zero cross-tenant / cross-permission data leak pada pencarian & AI RAG; p95 latency sesuai target NFR; *memory footprint* server secara signifikan lebih ringan dibanding suite berbasis JVM/Node/LibreOffice.

### 9.2 Risiko Utama & Mitigasi
| Risiko | Dampak | Mitigasi |
| :--- | :--- | :--- |
| **Scope Creep & Kompleksitas Build-from-Scratch** | Produk tidak kunjung rilis / setengah matang di semua sisi. | Wajib eksekusi ketat per *Wave*; gunakan *lightweight permissive Rust crates* (`yrs`, `IronCalc`, `Tantivy`) daripada menulis ulang primitif low-level dari nol. |
| **Kompleksitas WebRTC SFU (Meetings)** | Kualitas video/audio tidak stabil di jaringan enterprise / NAT ketat. | Pisahkan interface media plane agar bisa mulai cepat dengan *SFU ringan* (LiveKit Apache-2.0) atau transisi mulus ke SFU Rust (`str0m`) setelah R&D matang. |
| **Kebocoran Data via AI Copilot (RAG)** | Fatal bagi kepercayaan Enterprise. | Terapkan *document-level ACL filtering* via Rust Permission Engine di layer retrieval sebelum konteks masuk ke prompt LLM + tes keamanan otomatis. |
| **Beban Performa Web App** | Aplikasi terasa berat seperti suite web lama. | Arsitektur frontend modular dengan *lazy-loading* per modul, *virtualized list/grid*, dan pemrosesan berat dipindah ke Web Worker / WASM (`IronCalc`) / Rust backend. |
