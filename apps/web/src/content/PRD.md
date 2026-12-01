# Product Requirements Document (PRD) — Achilles

| Metadata | Detail |
| :--- | :--- |
| **Product Name** | **Achilles** |
| **Document Status** | Draft v1.2 (Aligned with UX & Prototype Baseline) |
| **Target Platform** | Web Application (Web-first) |
| **Planned Tech Stack** | Frontend: Vite + React · Backend: Rust |
| **Target Segment** | Internal Teams → Mid-Market → Enterprise |
| **Core Value Proposition** | All-in-one Collaboration & Productivity Suite (Lark + Google Workspace) dengan **Built-in Permission-Aware AI Copilot** |

---

## 1. Executive Summary & Product Vision

### 1.1 Latar Belakang Masalah
Organisasi modern umumnya terjebak di antara dua ekstrem:
1. **Tool Sprawl:** Menggunakan Slack untuk chat, Zoom untuk meeting, Google Workspace untuk dokumen/sheet/slide, Notion/Airtable untuk database operasional, dan Jira/Asana untuk task — menyebabkan biaya lisensi membengkak, konteks terpecah, dan data sulit diakses oleh AI secara terpadu.
2. **Suite yang Terfragmentasi atau Kaku:** Suite tradisional (seperti Google Workspace) kuat di dokumen & spreadsheet namun lemah di komunikasi real-time, database operasional (*no-code base*), dan workflow approval. Sebaliknya, suite modern (seperti Lark) sangat kuat di integrasi chat & Base namun sering membingungkan user di batas antara Docs/Sheets/Base dan memiliki keterbatasan kontrol privasi/AI untuk sebagian enterprise.

### 1.2 Visi Produk
**Achilles** adalah *all-in-one digital workspace* berbasis web yang menyatukan komunikasi (**Message, Meetings, Calendar, Contacts**), produksi dokumen & data operasional (**Workspace Hub: Drive, Wiki, Docs, Sheets, Slides, Forms, Base**), dan eksekusi kerja (**Tasks & Approvals**) dalam satu platform kohesif — ditenagai oleh **Built-in AI Copilot** yang memahami konteks lintas modul secara aman sesuai hak akses (*permission-aware*).

### 1.3 Diferensiasi Utama
- **Unified Workspace Hub (Anti Tumpang Tindih):** Satu pintu untuk file, dokumen tradisional (Docs, Sheets, Slides), survei (Forms), dan aplikasi data relasional (Base), dengan batas kegunaan jelas namun saling terhubung di level engine.
- **Balanced UX (Chat-Centric & Hub-Centric):** Mengakomodasi dua gaya kerja — user yang hidup di chat (ala Lark) maupun user yang bekerja langsung di dokumen/kalender (ala Google Workspace).
- **Native Permission-Aware AI Copilot:** AI tertanam di setiap modul (bukan sekadar chatbot terpisah), hanya mengakses data sesuai hak akses user, serta siap mendukung *Bring Your Own Key (BYOK)* / *Private LLM* untuk standar enterprise.
- **High-Performance Rust Core:** Dibangun untuk real-time collaboration berlatensi rendah, hemat sumber daya, dan siap melayani deployment SaaS maupun Self-Hosted Enterprise di masa depan.

---

## 2. Target Audience, Personas & Deployment Strategy

### 2.1 Target Segmen
1. **Internal Organization (Dogfooding / Initial Adoption):** Tim lintas fungsi (Engineering, Product, Ops, HR, Finance) untuk validasi alur kerja harian end-to-end.
2. **Startup & Growing Companies (SME / Mid-Market):** Tim yang ingin memangkas *tool sprawl* dengan satu suite modern plus AI Copilot bawaan.
3. **Enterprise:** Organisasi besar yang membutuhkan struktur organisasi kompleks, *SSO/SCIM*, *RBAC* granular, *Audit Log*, *Data Loss Prevention (DLP)*, dan *AI Governance*.

### 2.2 User Personas Utama
| Persona | Kebutuhan Utama | Modul Prioritas |
| :--- | :--- | :--- |
| **Knowledge Worker / IC** | Komunikasi cepat, rapat efisien, kolaborasi dokumen, satu daftar tugas harian yang jelas. | Message, Meetings, Calendar, Docs, My Tasks, AI Copilot |
| **Operations / Project Manager** | Tracking proyek terstruktur, form input tim/klien, dashboard KPI, automasi notifikasi. | Base, Forms, Sheets, Calendar, Tasks, AI Copilot |
| **People Manager / Executive** | Review cepat, approval pengajuan dari chat/inbox, ringkasan progres lintas proyek tanpa buka banyak tab. | Approvals, Global AI Copilot, Meetings (AI Minutes), Slides |
| **IT / Security Admin (Enterprise)** | Manajemen user berbasis Org Chart, SSO, kontrol akses eksternal, kepatuhan data & kontrol AI. | Admin Console, Contacts/Directory, Audit Logs, DLP, AI Governance |

### 2.3 Strategi Deployment: *"Cloud-First, Self-Host Ready"*
Keputusan komersial (SaaS vs On-Premise) dapat difinalisasi belakangan, namun **arsitektur produk wajib didesain *Self-Host Ready* sejak hari pertama**:
- Isolasi data *multi-tenant* eksplisit (`org_id` / `tenant_id` di seluruh entitas inti).
- Tidak bergantung pada layanan cloud proprietary yang terkunci (abstraksi untuk Object Storage S3-compatible, Database, Cache/Broker, dan LLM Provider).
- Konfigurasi berbasis *environment* dan *container-friendly* agar mudah dideploy di infrastruktur SaaS maupun *private cloud / on-premise* enterprise.

---

## 3. Information Architecture & UX Principles

### 3.1 Filosofi UX: Seimbang (*Balanced Chat + Hub*, Minimalis & *Progressive Disclosure*)
- **Untuk pengguna Chat-Centric:** Dari dalam chat/grup (dengan avatar monogram grup yang jelas tanpa simbol `#`) bisa langsung membuat Meeting, membuat/membagikan Doc/Sheet/Slide/Base (otomatis mewarisi akses anggota chat), mengonversi pesan menjadi Task, dan menyetujui *Approval Card* langsung di thread.
- **Untuk pengguna Hub-Centric:** Setiap modul dapat dibuka sebagai workspace mandiri yang fokus penuh tanpa gangguan notifikasi chat, dengan *progressive disclosure* (aksi sekunder seperti filter lanjutan, panel detail, dan aksi per baris muncul saat dibutuhkan/hover agar layar tetap tenang).

### 3.2 Struktur Navigasi Global (Web App)
```text
[Primary Left Navigation Sidebar — Lark-Style Collapsible: 220px ↔ 64px]
├── Top Controls        → User Avatar (Presence Status) + Tombol '+' Quick Create + Collapse Toggle
├── Global Search       → Search Bar (Cmd/Ctrl + K) — Command Palette lintas semua modul
├── ─── Modules ───
├── Home / Inbox        → Greeting + DND + Copilot History + Quick AI 1-baris, Unified Inbox (All/Mentions/Approvals), Recent Files, Today
├── Chat (Messenger)    → DM, Group Chat (Monogram Avatar), Threads, Urgent/Buzz, Pinned Tabs
├── Mail                → Email terintegrasi (Inbox, Sent, Archive, Compose)
├── Calendar            → Personal, Team, Shared & Room Calendars + Dual Timezone
├── Meetings            → Join/Create Meeting, Scheduled Meetings, Recordings & AI Minutes
├── Workspace (Hub)     → 1 Pintu untuk Drive, Wiki, Docs, Sheets, Slides, Forms, Base (Multi-Table Relational + Schema ER + App Studio)
├── Tasks               → 2 Scope: My Tasks (Cross-Module Hub) & Projects (Jira-Level Agile: Backlog, Active Sprint Board, List, Epic Timeline)
├── Approvals           → Dedicated Approval Inbox + Base-Backed Audit
├── Contacts            → Org Chart / Internal Directory, Groups & External Contacts
├── ───────────────
├── Admin Console       → Enterprise Security, DLP/Watermark, SSO, AI Governance & Audit Logs
└── Workspace Footer    → Active Workspace Card + Light/Dark Theme Toggle

[Contextual Module Sidebar (264px, Collapsible via Top Bar)]
└── Daftar percakapan Chat, folder Mail, kalender, Drive/Wiki, scope Tasks/Projects, dll. (sembunyi otomatis di Home)

[Persistent Global AI Utility]
└── Achilles AI Copilot Dock → Floating Glass Pill di bottom-center area kerja (expand ke atas, multi-session History, toggle Dock ke Right Sidebar, shortcut Cmd/Ctrl + J)
```

### 3.3 Kebijakan Akses Eksternal (Phase Baseline)
| Modul | Akses Eksternal (Luar Organisasi) | Catatan |
| :--- | :--- | :--- |
| **Message** | **Internal Only** (Fase Awal) | *External Chat / Shared Channel* dengan vendor/klien masuk fase lanjut. |
| **Meetings** | **Wajib Akun** (Fase Awal) | *Anonymous Guest Join* via link tanpa login masuk fase lanjut. |
| **Workspace Hub** | **Guest Access Terbatas** (ala Google Workspace) | Mendukung *link sharing* / *guest invite* dengan role *Viewer / Commenter / Editor* (tunduk pada kebijakan Admin Org). **Forms** mendukung *Public Submission* tanpa login. |
| **Calendar** | **Internal + External Invite (iCal/Email Invite)** | Mengundang eksternal ke event saat fitur email/SMTP notifikasi aktif. |

---

## 4. Functional Requirements (Detail per Modul)

### 4.1 Platform Core & Identity
Fondasi lintas seluruh modul:
- **Authentication:** Email/Password, Magic Link, MFA/2FA (TOTP/Passkey), serta Enterprise SSO (SAML 2.0, OIDC).
- **Multi-Tenant Organization:** Satu akun dapat tergabung di satu atau beberapa organisasi (*workspace switcher*), dengan isolasi data ketat antar organisasi.
- **Global Search (`Cmd/Ctrl + K`):** Pencarian instan & filter lintas Message, Contacts, Calendar Events, Meeting Transcripts, Docs, Sheets, Slides, Forms, Base records, dan Tasks — 100% menghormati *permission* user.
- **Unified Notification Center:** Menggabungkan `@mentions`, balasan thread, komentar dokumen, undangan kalender, assignment task, dan permintaan approval dengan pengaturan *Do Not Disturb (DND)* dan preferensi per modul.

---

### 4.2 Contacts (Directory & Org Chart)
Menjadi *source of truth* identitas dan struktur pelaporan yang digunakan oleh Message, Calendar, Workspace Permissions, dan Approvals.

- **Internal Directory & Org Chart:**
  - Hierarki departemen / divisi multi-level (*Department Tree*).
  - Relasi pelaporan (*Direct Manager / Reporting Line*) untuk kebutuhan routing *Approvals* dan eskalasi.
  - **User Profile Card:** Nama, jabatan, departemen, zona waktu, jam kerja, status ketersediaan (*Available, In a Meeting, Busy, OOO* — tersinkronisasi otomatis dengan Calendar & Meetings), tombol cepat (*Message, Call/Meet, View Calendar*).
- **Groups / User Groups:** Grup lintas departemen (misal: `All Engineering`, `Project Alpha`) yang dapat di-`@mention`, diundang ke Calendar, atau diberi akses massal di Workspace Hub.
- **External Contacts:** Direktori kontak eksternal (klien, vendor, partner) untuk persiapan kolaborasi Guest di Workspace, undangan Calendar, dan integrasi modul Email di masa depan.

---

### 4.3 Message (Internal Communication Core)
Sistem komunikasi real-time internal berkecepatan tinggi.

- **Tipe Percakapan:**
  - *Direct Message (1:1)* dan *Group Chat* ad-hoc.
  - *Channels* (Public & Private) berbasis topik, proyek, atau departemen; opsi *Department Channel* yang otomatis menyinkronkan anggota dari Contacts/Org Chart.
- **Fitur Pesan & Interaksi:**
  - Rich text formatting, code block, `@mention` user/grup/all, `#channel` link, emoji reactions, quote/reply, dan **Threads** untuk menjaga channel tetap rapi.
  - **Rich Link Preview & Action Cards:** Menempel link Doc/Sheet/Slide/Form/Base otomatis menampilkan kartu preview interaktif (judul, pemilik, tombol minta akses jika belum punya akses). Mendukung kartu interaktif untuk *Approval* dan *Meeting Invite*.
  - **Urgent / Buzz Message:** Notifikasi prioritas tinggi dengan indikator baca (*read receipt* per anggota di grup/DM).
  - **File & Media Sharing:** Upload lampiran langsung ke chat, preview inline (gambar, PDF, video), serta opsi *"Save to Drive"*.
  - **Pin, Bookmark & Chat Tabs:** Sematkan pesan penting dan sematkan *Pinned Tabs* di bagian atas grup/channel (misal: tautan langsung ke Base proyek atau Wiki tim).
- **Integrasi & Otomasi:**
  - Incoming/Outgoing Webhooks & Custom Bots untuk notifikasi CI/CD, alert monitoring, atau integrasi internal.
  - Konversi pesan apa saja menjadi **Task** (1 klik) atau **Follow-up Calendar Event**.

---

### 4.4 Calendar (Time & Resource Management)
Pengelolaan jadwal individu, tim, dan aset organisasi.

- **Multi-Calendar Views:** Day, Week, Work Week, Month, Agenda, serta dukungan *Multi-Timezone* (kolom zona waktu sekunder).
- **Tipe Kalender:**
  - *Personal Calendar* & *Working Hours / OOO Status*.
  - *Team / Shared Calendar* (misal: jadwal rilis, jadwal cuti tim, jadwal on-call).
  - *Resource / Room Calendar* (booking ruang rapat fisik atau perangkat kantor dengan deteksi konflik otomatis).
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
  - *Access Control (Phase Baseline):* Peserta wajib login akun Achilles; Host memiliki kontrol *Lobby / Waiting Room*, *Lock Meeting*, dan *Mute All*.
- **In-Meeting Experience:**
  - HD Audio & Video (adaptive bitrate), grid/speaker/spotlight layout, virtual background/blur.
  - *Screen Sharing* (seluruh layar, jendela, atau tab) + *Co-viewing / Live Collaboration* pada Doc/Slide/Base langsung di samping layar video.
  - *In-Meeting Chat*, *Raise Hand*, emoji reactions, dan *Breakout Rooms* (untuk workshop/enterprise).
- **Recording, Transcript & AI Minutes (Killer Feature):**
  - *Cloud Recording* tersimpan otomatis di Workspace/Meetings dengan kontrol akses mengikuti daftar peserta rapat.
  - *Real-time Live Transcription* dengan *Speaker Diarization* (identifikasi pembicara otomatis dari akun peserta) dan dukungan multibahasa (termasuk Bahasa Indonesia & Inggris).
  - **Achilles AI Minutes:** Pasca-rapat, otomatis menghasilkan dokumen terstruktur berisi: Ringkasan Eksekutif, Poin Diskusi Utama, Keputusan (*Key Decisions*), dan **Action Items** lengkap dengan PIC & tenggat waktu yang bisa didorong 1-klik ke **My Tasks** atau **Base**.

---

### 4.6 Workspace Hub (Unified Drive, Wiki, Office & Base)
Satu hub navigasi dengan tipe aset yang jelas saat user klik **`+ New`**, sehingga tidak ada kebingungan antara fitur Office dan Base.

#### A. Drive & Wiki (File Management & Knowledge Hub)
- **Struktur Penyimpanan:** *My Drive* (pribadi), *Shared with Me*, *Shared Drives* (milik departemen/tim sehingga file tidak hilang saat karyawan resign), dan *Trash/Recovery*.
- **Wiki / Knowledge Spaces:** Navigasi pohon halaman (*hierarchical sidebar tree*) di atas aset Docs, Sheets, Slides, dan Base untuk dokumentasi SOP, handbook perusahaan, dan dokumentasi produk.
- **Universal File Preview & Versioning:** Upload & preview file umum (PDF, gambar, video, audio, arsip) + *Version History* dengan kemampuan *compare & restore*.
- **Sharing & Guest Permission (ala Google Workspace):**
  - Role granular: *Viewer, Commenter, Editor, Manager/Owner*.
  - *Permission Inheritance* per folder/Wiki Space dengan kemampuan override di level file.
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

#### A. Tasks — 2 Scope: My Tasks & Jira-Level Agile Projects
Modul terpadu yang memisahkan daftar kerja pribadi lintas modul (**My Tasks**) dan suite manajemen proyek Agile setara Jira (**Projects**):
- **Scope 1 — My Tasks (Cross-Module Action Hub):**
  - **Aggregasi & Two-Way Sync:** Tugas pribadi (*Personal To-Do*), pesan yang dikonversi dari **Chat**, *Action Items* dari **AI Meeting Minutes**, `@mention` checklist dari **Docs**, email yang dikonversi dari **Mail**, serta record yang di-assign ke user di **Base** (perubahan status/deadline tersinkronisasi dua arah).
  - **Tampilan & Filter:** Mendukung **List View** dan **Board View**, filter waktu (*All / Today / Upcoming / Overdue / Completed*), serta filter sumber modul & prioritas di balik kontrol *Filter* (*progressive disclosure*).
- **Scope 2 — Projects (Jira-Level Agile Suite):**
  - Daftar proyek di sidebar Tasks (misal: `WEB` *Website Redesign*, `Q4L` *Q4 Launch*, `ONB` *Team Onboarding*) dengan tombol inline **`+ New Project`**.
  - **Sequential Issue Keys & Issue Types:** Penomoran isu berurutan per proyek (misal `WEB-101`, `Q4L-201`) dengan tipe isu **`Epic`**, **`Story`**, **`Task`**, dan **`Bug`**.
  - **4 Tampilan Agile Terintegrasi:**
    1. **Active Sprint Board:** Papan Kanban 4 kolom (**To Do · In Progress · In Review · Done**) dengan header *Sprint Goal*, rentang tanggal sprint, total **Story Points**, progres penyelesaian, dan tombol **`Complete Sprint`**.
    2. **Backlog & Sprint Planning:** Pengelompokan *Active Sprint*, *Planned Sprints* (dengan tombol **`Start Sprint`**), dan *Product Backlog* plus aksi **`+ New Sprint`** serta pemindahan isu antar sprint.
    3. **List View:** Tabel padat berdensitas tinggi dengan filter tipe isu, prioritas, sprint, dan pencarian instan.
    4. **Epic Timeline / Roadmap:** Garis waktu visual per **Epic** lengkap dengan rentang tanggal (`startDate` → `dueDate`), jumlah child issues, dan progres penyelesaian.
  - **Issue Detail Panel (Rich Inspector):** Panel detail di sisi kanan dengan dukungan **Subtasks** (checklist tambah & toggle progres), **Dependencies** (*Blocked-by* link ke Issue Key lain), **Comments Thread**, **Story Points**, **Labels**, **Reporter / Assignee**, relasi **Epic**, serta integrasi *time-blocking* ke **Calendar**.

#### B. Approvals (Dedicated Inbox di Atas Engine Form + Base + Org Chart)
- **UX Khusus Manager & Karyawan:** Menu **Approvals** dengan tab *Submit New*, *Pending My Approval*, *Submitted by Me*, dan *CC'd to Me*.
- **Approval Workflow Engine:**
  - Definisi formulir pengajuan menggunakan engine **Forms** (contoh template bawaan: Cuti, Reimburse, Purchase Request, Akses Sistem, Document Sign-off).
  - Routing dinamis berbasis **Org Chart (Contacts)** (misal: *Direct Manager → Department Head → Finance*), mendukung *Sequential*, *Parallel (All/Any)*, *Conditional Routing* (misal: nominal > Rp 10 juta naik ke VP), dan *Delegation* saat approver sedang OOO.
  - **Interactive Message Cards:** Notifikasi persetujuan muncul di **Message** dengan tombol langsung *Approve / Reject / Request Revision* + catatan.
  - **Base-Backed Storage:** Semua riwayat pengajuan otomatis tersimpan di tabel **Base** departemen terkait untuk pelaporan, audit trail, dan ekspor ke Sheets.

---

### 4.8 Achilles AI Copilot (Built-in Cross-Suite AI)

#### A. Prinsip Arsitektur AI
1. **Permission-Aware RAG (Wajib untuk Enterprise):** Copilot hanya boleh mengambil konteks dari chat, dokumen, meeting, dan Base yang secara sah dapat diakses oleh user yang sedang bertanya. Tidak ada kebocoran data lintas hak akses.
2. **Traceable Citations:** Setiap jawaban Copilot yang merujuk data internal wajib menyertakan tautan sumber yang bisa diklik (pesan chat, baris Base, timestamp transkrip meeting, atau paragraf Docs).
3. **Human-in-the-Loop untuk Aksi Mutasi:** Copilot dapat mengusulkan aksi (mengirim pesan, membuat event kalender, mengubah data Base, membuat task), namun aksi tulis/kirim wajib mendapat konfirmasi user (*preview & confirm*) kecuali diizinkan secara eksplisit dalam *Base Automation*.
4. **Model Agnostic & Privacy-First:** Arsitektur LLM terabstraksi sehingga mendukung cloud LLM, **BYOK (Bring Your Own Key)**, maupun **Self-Hosted / Private LLM** untuk enterprise, dengan jaminan *zero training on customer data*.

#### B. Kapabilitas & Interaksi AI Copilot
| Area | Kapabilitas Utama |
| :--- | :--- |
| **Global Copilot (Floating Dock / Side Panel)** | Tampil sebagai **floating glass dock** di bagian bawah-tengah area kerja (dapat di-expand ke atas atau di-**Dock ke Right Sidebar** kapan saja via `Cmd/Ctrl + J`), dilengkapi **Multi-Session Chat History** (daftar sesi sebelumnya, `+ New chat`, hapus sesi). Mendukung tanya-jawab lintas workspace, pencarian semantik, perbandingan dokumen, dan *daily briefing* (agenda hari ini + task mendesak + chat belum dibaca). |
| **Message** | Ringkas channel/thread panjang yang belum dibaca; bantu *draft & polish* balasan; terjemahan real-time; ekstrak *action items* atau jadwal meeting dari percakapan. |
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

- **Identity & Provisioning:** SSO (SAML 2.0 / OIDC), SCIM 2.0 auto-provisioning/deprovisioning dari IdP (Okta, Entra ID, Google Identity), sinkronisasi Org Chart, dan *Session Management* (*force logout*, *session timeout*, *IP allowlisting*).
- **Access Control (RBAC & ABAC):** Role admin bertingkat (*Super Admin, Security Admin, Workspace/Drive Admin, Billing Admin*), kebijakan akses eksternal per departemen/grup.
- **Data Security & DLP (Data Loss Prevention):**
  - Enkripsi *in-transit* (TLS 1.3) dan *at-rest* (AES-256).
  - *Dynamic Watermarking* (nama & email user) pada layar Docs/Sheets/Slides/Base/Meetings.
  - Kontrol pencegahan kebocoran: blokir download/print/copy-paste untuk dokumen sensitif, batasan sharing eksternal (hanya domain terpercaya / whitelist).
  - *Data Retention & Legal Hold* (kebijakan penyimpanan pesan, file, dan rekaman meeting).
- **Audit Logs & Monitoring:** Pencatatan lengkap & dapat diekspor (SIEM-ready: JSON/CSV/Webhook) untuk aktivitas login, perubahan permission, akses/download file sensitif, ekspor data, perubahan admin, dan **AI Prompt/Access Audit Log**.
- **AI Governance Console:**
  - Toggle aktif/nonaktif AI per modul atau per departemen.
  - Penandaan folder/Base/channel sebagai **"AI-Excluded / Confidential"** agar tidak diindeks oleh RAG Copilot.
  - Konfigurasi model provider (Managed Cloud / BYOK / Private Endpoint) serta kuota/token budget per user atau departemen.

---

### 4.10 Email (Future Scope — Phase Akhir)
Modul Email sengaja tidak dieksekusi di fase awal karena kompleksitas tinggi pada *deliverability* (reputasi IP, SPF/DKIM/DMARC, anti-spam/anti-phishing, *abuse prevention*) dan *security trust*.

- **Persiapan Arsitektur Sejak Awal (Low-Cost Hooks):**
  - Model identitas di **Contacts** menyimpan alamat email utama & alias.
  - Notification service memisahkan *transactional email* (undangan, reset password, alert) dari *native mailbox*.
  - Desain *Unified Search* dan *AI Copilot RAG* bersifat modular agar sumber data `Email` dapat langsung dicolokkan di masa depan.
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
| **Backend Core (Rust)** | **Axum**, **Tokio**, **SQLx**, WebSockets (in-process broadcast untuk single-node, opsional Redis/NATS untuk multi-node cluster) | RAM sangat rendah, throughput real-time tinggi, dan sangat mudah dipaketkan untuk *Self-Host*. |
| **Centralized Permission (ReBAC)** | **Custom ReBAC/RBAC Engine di Rust + PostgreSQL** (meniru model Google Zanzibar / OpenFGA) | Satu mesin permission untuk seluruh modul & AI RAG tanpa perlu menjalankan service Go tambahan. |
| **Real-time CRDT Sync** | **`yrs` (Y-Rust, MIT)** di backend + **Yjs (MIT)** di React | Sinkronisasi kolaboratif real-time untuk Docs, Slides, dan metadata Base dalam 1 proses Rust. |
| **Docs Editor** | **Custom Block Editor di atas ProseMirror / Tiptap Core (MIT)** | Fitur Comments, Suggestion Mode, Slash Embed (Base/Sheets), dan AI Inline dibangun native agar bebas *vendor lock-in* Tiptap Pro. |
| **Sheets Engine** | **`IronCalc` (Pure Rust + WASM, MIT/Apache-2.0)** + Custom React Canvas Grid | Formula engine kompatibel Excel & import/export `.xlsx` berjalan **native di Rust & WASM** (jauh lebih ringan dan bebas biaya lisensi komersial dibanding Univer Pro / ONLYOFFICE). |
| **Slides Editor** | **Custom React Canvas Engine** (HTML5 Canvas / SVG / Konva MIT) + Rust `.pptx`/PDF exporter | Kontrol penuh untuk *live embed* chart dari Base/Sheets dan *AI Slide Generator*. |
| **Base & Forms Engine** | **100% Custom Clean-Room di Rust + PostgreSQL** (skema dinamis + JSONB/typed columns + virtual grid React) | Satu engine penyimpanan untuk Forms, Base, dan Approvals — nol duplikasi data & langsung terhubung dengan AI Field dan Automation. |
| **Search & AI Copilot (RAG & Agents)** | **`Tantivy` (Pure Rust Full-Text, MIT)** + **PostgreSQL `pgvector`** + **`Rig` (`0xPlaygrounds/rig`, Pure Rust LLM/Agent Framework, MIT)** | `Rig` mengabstraksi 20+ provider LLM (Cloud, BYOK, Ollama/Private LLM), tool calling, & streaming langsung di Rust; `Tantivy + pgvector` meniadakan kebutuhan Elasticsearch/Vector DB terpisah. |
| **Meetings (WebRTC)** | **Keputusan R&D Wave 1 (2 Opsi):**<br>• *Pure Rust:* SFU ringan berbasis **`str0m` / `webrtc-rs`** (MIT/Apache-2.0) — *zero non-Rust binary*, butuh investasi R&D media server.<br>• *Pragmatis Ringan:* **`LiveKit` (Apache-2.0)** khusus *media plane* (SFU/recording), seluruh signaling, akses, & AI Minutes dikontrol oleh Rust. | Satu-satunya komponen di mana *sidecar* ringan (LiveKit) patut dipertimbangkan karena kompleksitas WebRTC SFU/simulcast/NAT di skala enterprise. |
| **Storage** | **PostgreSQL** + **S3-compatible Object Storage** (lokal filesystem / MinIO / RustFS / AWS S3 / R2) | Mendukung deployment minimalis 1 server hingga multi-region enterprise. |

### 7.3 Peta Referensi ATM (*Amati – Tiru – Modifikasi*) per Modul
Prinsip **ATM** 100% aman secara hukum selama membedakan 2 kategori:
- **Pakai / Adaptasi Langsung (MIT / Apache-2.0):** Crate/library permisif yang aman dipakai langsung atau dimodifikasi dengan atribusi.
- **ATM Konsep & Arsitektur Saja (AGPL / GPL / SUL / Proprietary):** Amati UX, data model, & alur kerjanya, lalu bangun ulang bersih (*clean-room*) di Rust + React tanpa menyalin *source code*.

| Modul Achilles | Referensi Open-Source Terbaik (GitHub) | Lisensi (2026) | Cara ATM (Apa yang Diamati / Dipakai & Dimodifikasi) |
| :--- | :--- | :--- | :--- |
| **Message** | • **Zulip** (`zulip/zulip`)<br>• **Mattermost** (`mattermost/mattermost`)<br>• **VoceChat** (`Privoce/vocechat-server-rust`) | • Apache-2.0<br>• AGPL-3.0 (core)<br>• Mixed/CC BY-NC | ATM struktur *channels + threads* (Zulip/Mattermost) dan arsitektur server chat super ringan di **Rust + React** (VoceChat ~20MB) → modifikasi tambah *Rich Cards*, *Urgent/Buzz*, & *AI Summary*. |
| **Contacts & Permissions** | • **OpenFGA** (`openfga/openfga`) | • Apache-2.0 | ATM model *Zanzibar ReBAC* (tuple hubungan user-grup-aset) → implementasi ringan di Rust + Postgres yang langsung terhubung ke Org Chart & filter ACL AI RAG. |
| **Calendar** | • **Schedule-X** (`schedule-x/schedule-x`)<br>• **Cal.diy** (`calcom/cal.diy`) | • MIT (core)<br>• MIT | **Pakai/modifikasi** UI kalender React dari Schedule-X + ATM logika *Free/Busy availability* & timezone dari Cal.diy → modifikasi tambah *Resource/Room Booking* & *AI Smart Scheduling*. |
| **Meetings** | • **LiveKit** (`livekit/livekit`)<br>• **str0m** (`algesten/str0m`) | • Apache-2.0<br>• MIT/Apache-2.0 | Pakai/ATM pola SFU, recording (`egress`), & AI audio pipeline LiveKit (atau bangun pure-Rust via `str0m`) → modifikasi tambah *AI Live Transcript & Minutes → My Tasks/Base*. |
| **Drive & Wiki** | • **AFFiNE** (`toeverything/AFFiNE`) | • MIT (Client) / MPL-2.0 (CE) | ATM arsitektur **React + Rust CRDT (`y-octo`)** & pohon navigasi Wiki/Workspace → modifikasi tambah *Shared Drives* & *Google Workspace-style Guest Sharing*. |
| **Docs** | • **Tiptap Core** (`ueberdosis/tiptap`)<br>• **Yjs / `yrs`** (`y-crdt/y-crdt`) | • MIT<br>• MIT | **Pakai langsung** sebagai fondasi editor + CRDT Rust → bangun sendiri *Comments*, *Suggestion Mode*, *Live Embed Base/Sheets*, & *AI Writing Assist*. |
| **Sheets** | • **IronCalc** (`ironcalc/IronCalc`)<br>• **Grist** (`gristlabs/grist-core`) | • MIT/Apache-2.0<br>• Apache-2.0 | **Pakai langsung** `IronCalc` (Pure Rust + WASM + `.xlsx`) + ATM pola relasi/ACL dari Grist → bangun custom React Canvas Grid + *AI Formula/Analytics*. |
| **Slides** | • **PPTist** (`pipipi-pikachu/PPTist`) | • AGPL-3.0 *(ATM konsep saja!)* | ATM desain fitur web PowerPoint paling lengkap (canvas element, alignment, presenter mode, `.pptx` export, AI PPT) → bangun ulang bersih di **React + Canvas + Rust**. |
| **Forms** | • **Formbricks** (`formbricks/formbricks`)<br>• **HeyForm** (`heyform/heyform`)<br>• **SurveyJS** (JSON schema) | • AGPL-3.0 *(ATM saja)*<br>• AGPL-3.0 *(ATM saja)*<br>• MIT | ATM UX *form builder*, *conditional branching*, & *summary chart* → modifikasi besar: satukan *backing storage* langsung ke engine **Base** Achilles. |
| **Base & Automation** | • **Baserow** (`baserow/baserow`)<br>• **Teable** (`teableio/teable`)<br>• **Activepieces** (`activepieces/activepieces`) | • MIT (core)<br>• AGPL-3.0 *(ATM saja)*<br>• MIT (core) | ATM dynamic PostgreSQL table (Baserow), UX *Lark Base* & virtual grid (Teable), serta engine *trigger-action workflow* (Activepieces) → bangun native di Rust + tambah **AI Field** & **Approvals**. |
| **AI Copilot & RAG** | • **Rig** (`0xPlaygrounds/rig`)<br>• **Onyx** (`onyx-dot-app/onyx`)<br>• **Dify** (`langgenius/dify`) | • MIT (Pure Rust)<br>• MIT (core)<br>• Mod. Apache-2.0 | **Pakai langsung `Rig`** di Rust backend + ATM pola *Hybrid Search & Citations* (Onyx) & *RAG ingestion* (Dify) → modifikasi dengan *Strict Permission-Aware ACL* + *BYOK/Private LLM*. |
| **Email *(Future)*** | • **Stalwart** (`stalwartlabs/stalwart`) | • AGPL-3.0 / SEL | Referensi arsitektur emas **100% Rust** untuk Fase 5 (JMAP/IMAP/SMTP/CalDAV/CardDAV, spam filter, DMARC/DKIM dalam 1 binary Rust). |

---

## 8. Suggested Phased Roadmap (High-Level)

Meskipun seluruh fitur di atas adalah cetak biru penuh **Achilles**, eksekusi bertahap disarankan agar cepat dipakai secara internal (*dogfooding*) dan meminimalkan risiko:

1. **Wave 1 — Core Communication & Foundation:**
   - Auth, Multi-tenant Org, Centralized Rust Permission Engine, **Contacts & Org Chart**, **Message** (internal), **Calendar** (dasar), **Meetings** (WebRTC SFU + recording + AI Live Transcript/Minutes), Global Search (`Tantivy` dasar).
2. **Wave 2 — Unified Workspace Core & Tasks:**
   - **Workspace Hub** (**Drive & Wiki**, **Docs**, **Forms**, **Base** inti: Grid/Kanban/Calendar/Relations), **My Tasks** (sync lintas Message, Meetings, Docs, Base), **AI Copilot v1** (Permission-aware Global Q&A, Message summary, Docs assist, Meeting Minutes).
3. **Wave 3 — Full Office Parity, Workflows & Deep AI:**
   - **Sheets** penuh (`IronCalc` Rust/WASM + Canvas Grid), **Slides** penuh, **Base** lanjutan (Gantt, Dashboard, Automation, AI Field), **Approvals** (Org-Chart routing + Message Action Cards), **AI Copilot v2** (Sheets formula/analytics, Slides generator, Prompt-to-Base, Pre-Meeting Brief).
4. **Wave 4 — Enterprise Readiness & Expansion:**
   - Full **Admin Console** (SSO SAML/OIDC, SCIM, DLP/Watermarking, SIEM Audit Logs, AI Governance BYOK/Private LLM), Self-Hosted Enterprise packaging (single/minimal container Rust), External Guest Meetings & External Shared Channels.
5. **Wave 5 — Email Ecosystem:**
   - Integrasi Email Client (OAuth Gmail/Outlook/IMAP) → Evaluasi dan pembangunan Native Achilles Mail.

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
