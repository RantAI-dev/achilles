// Modules whose web code talks to the server through the transport router. The contract suite in
// tests/contract/ also runs a listed module's tests against the demo transport (docs/cutover.md).
// A module is added here by its web migration row, together with its demo handlers.
// `teams` names the contract suite for /v1/teams; the shell reaches teams through `admin.teams` and
// `contacts`.
// W2-7: `contacts.departments` and `contacts.groups` name both the Contacts features and their contract
// suites; `admin.departments` and `admin.groups` are the Admin tabs that edit them.
// W3-2w: `calendar` is the Calendar module (events, free/busy, room timeline and availability); the
// server names it `calendar.events`, which `expandCapabilities` maps. `calendar.settings` is the
// settings, holidays and rooms suite, edited from Admin.
// W3-3w: `calendar.recurrence` is the recurrence suite and the series controls in the Calendar form.
// W3-4w: `calendar.rsvp` (RSVP, propose time, reminders, the conference routes) and
// `calendar.notifications` (the calendar notification kinds) name their contract suites.
export const MIGRATED_MODULES: readonly string[] = [
  'admin',
  'admin.users',
  'admin.teams',
  'teams',
  'contacts',
  'chat',
  'notifications',
  'contacts.departments',
  'contacts.groups',
  'admin.departments',
  'admin.groups',
  'admin.chats',
  'calendar',
  'calendar.settings',
  // W3-6w: Meetings and its host controls.
  'meetings',
  'meetings.host',
  // W3-9w: meeting recordings, listed with meetings.host.
  'meetings.recording',
  // In-org calls; the demo handlers pass the `calls` contract suite.
  'calls',
  // Calls in ext_dm and external groups; the demo handlers pass the `calls.crossOrg` contract suite.
  'calls.crossOrg',
  // `calendar.events` names the events contract suites; its live-availability case needs the meetings handlers.
  'calendar.events',
  'calendar.recurrence',
  'calendar.rsvp',
  'calendar.notifications',
  // W4-2w: the Workspace module (Drive, Spaces, sharing, share links) and its contract suites: Spaces
  // and settings, and assets.
  'workspace',
  'workspace-spaces',
  'workspace-assets',
  // W4-2w: direct asset grants (sharing).
  'workspace-sharing',
  // W4-2w: share links on the demo transport; the Share dialog and /share/{token} page come later.
  'workspace-share-links',
  // W4-2w: Trash and the org storage read on both doors.
  'workspace-trash',
  'workspace-storage',
  // Drive upload-init, attach, thumbnails, duplicate and downloads on both doors.
  'workspace-files',
  'workspace-downloads',
  // Docs comment threads and mentions on both doors; the screens come with the editor.
  'docs.comments',
  // Comment threads on a slide of a deck or an object of it, on both doors.
  'slides.comments',
  // The version history of a document on both doors; the panel comes with it.
  'docs.versions',
  // The version history of a Drive file on both doors: the panel, restore, pins and a new version.
  'drive.versions',
  // The sheet on the document socket; no capability, only its contract suite.
  'crdt-sheet',
  // The filter of a sheet, whose value the demo's socket judges like the server.
  'sheets.filter',
];

// Features with web code for the server and no demo handlers. Not in the list above on purpose: a
// contract suite of a listed name is also run against the demo transport.
export const SERVER_ONLY_FEATURES: readonly string[] = ['office.import', 'sheets.export'];
