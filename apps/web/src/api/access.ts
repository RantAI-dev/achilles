import type { AdminTab } from '../store/types';
import type { ModuleId, WorkspaceAssetType } from '../types/achilles';
import type { ApiMode } from './config';
import { SERVER_ONLY_FEATURES } from './migratedModules';
import type { UploadLimits } from './uploadLimits';

/**
 * Everything the shell can show or hide: the modules, plus shell features that later tickets back
 * on the server. The server lists the keys it backs in `capabilities`.
 */
export type FeatureKey =
  | ModuleId
  | 'search'
  | 'copilot'
  | 'docs'
  | 'dlp'
  | 'presence'
  | 'notifications'
  // The department tree and user groups in Contacts (W2-7).
  | 'contacts.departments'
  | 'contacts.groups'
  // Comment threads and mentions on a document.
  | 'docs.comments'
  // Comment threads on a slide or an object of a deck.
  | 'slides.comments'
  // The version history of a document.
  | 'docs.versions'
  // Download of a document as a Word file; server only, the demo builds none.
  | 'docs.export'
  // The version history of a Drive file.
  | 'drive.versions'
  // Calendar settings, holidays and rooms (W3-2w); the module itself is the `calendar` ModuleId.
  | 'calendar.settings'
  // Host controls for Meetings (W3-6w).
  | 'meetings.host'
  // Meeting recording capture (W3-9w).
  | 'meetings.recording'
  // Recurring events and their edit scopes (W3-3w), on the same door as `calendar`.
  | 'calendar.recurrence'
  // In-org calls from Chat: buttons, ring overlay and call dock.
  | 'calls'
  // RSVP, propose time, reminders and the Achilles meeting link, and the calendar notification kinds
  // (W3-4w), on the same door as `calendar`.
  | 'calendar.rsvp'
  | 'calendar.notifications'
  // The Workspace module: Drive, Spaces, settings, sharing and share links (W4-2w).
  | 'workspace'
  // Import of Office files into Drive; server only, the demo builds none.
  | 'office.import'
  // CSV download of a sheet; server only, the demo builds none.
  | 'sheets.export'
  // One file kind's editor (W4-2w). Not in MIGRATED_MODULES and not a server capability yet, so the
  // demo door and a hybrid door show them, and a server door without hybrid hides them.
  | 'workspace.doc'
  | 'workspace.sheet'
  | 'workspace.slide'
  | 'workspace.form'
  | 'workspace.base'
  | `admin.${AdminTab}`;

/** The feature key of one file kind's editor. */
export function workspaceKindKey(type: WorkspaceAssetType): FeatureKey {
  return `workspace.${type}`;
}

/** The order every "first accessible Admin tab" uses; `dlp` first keeps the demo's default. */
export const ADMIN_TABS: readonly AdminTab[] = [
  'dlp',
  'sso',
  'ai_gov',
  'audit',
  'teams',
  'users',
  'departments',
  'groups',
  'chats',
];

export type FeatureRoute = 'api' | 'demo' | 'hidden';

export interface RouteContext {
  mode: ApiMode;
  hybrid: boolean;
  capabilities: readonly string[];
  migrated: readonly string[];
}

/** Where one feature's calls go (docs/cutover.md, "Two doors"). */
export function routeFeature(key: FeatureKey, ctx: RouteContext): FeatureRoute {
  if (ctx.mode === 'demo') return 'demo';
  const backed = ctx.migrated.includes(key) || SERVER_ONLY_FEATURES.includes(key);
  if (ctx.capabilities.includes(key) && backed) return 'api';
  return ctx.hybrid ? 'demo' : 'hidden';
}

export interface Access {
  route(key: FeatureKey): FeatureRoute;
  canAccess(key: FeatureKey): boolean;
  /** Whether this is the demo door itself, as opposed to a server door (hybrid included). */
  demoDoor: boolean;
  /** The upload size limit and storage availability the session's `/me` named. */
  uploadLimits: UploadLimits;
  /** Visible modules, in the order of the rail. */
  visibleModules: ModuleId[];
  canSwitchPersona: boolean;
  canResetDemo: boolean;
  canSignOut: boolean;
}
