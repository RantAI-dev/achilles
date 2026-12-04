// Modules whose web code talks to the server through the transport router. The contract suite in
// tests/contract/ also runs a listed module's tests against the demo transport (docs/cutover.md).
// A module is added here by its web migration row, together with its demo handlers.
// `teams` names the contract suite for /v1/teams; the shell reaches teams through `admin.teams` and
// `contacts`.
// W2-7: `contacts.departments` and `contacts.groups` name both the Contacts features and their contract
// suites; `admin.departments` and `admin.groups` are the Admin tabs that edit them.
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
];
