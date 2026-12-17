import type { AppMode, ModuleId } from '../types/achilles';

export type DocsRouteTab = 'requirements' | 'architecture';

export interface ParsedAppRoute {
  appMode: AppMode;
  activeModule: ModuleId;
  docsTab: DocsRouteTab;
  /** The open chat room from `/chat/<id>`, with its case kept; null for the bare list. */
  chatConversationId: string | null;
  /** The share link's token from `/share/<token>`, kept as written; null elsewhere. */
  shareLinkToken: string | null;
}

export const VALID_MODULES: readonly ModuleId[] = [
  'home',
  'agents',
  'chat',
  'mail',
  'calendar',
  'meetings',
  'workspace',
  'tasks',
  'approvals',
  'contacts',
  'admin',
];

const MODULE_SET = new Set<string>(VALID_MODULES);

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    // A malformed escape such as "%E0%A4%A" is not an id: treat the room as absent.
    return null;
  }
}

const SHARE_RE = /^\/share\/([^/]+)\/?$/i;

export function parseAppRoute(pathname: string): ParsedAppRoute {
  // Like `auth/paths.ts`: case-insensitive prefix, at most one trailing slash, token verbatim.
  // The workspace is the module it opens into; the opener consumes the token on arrival.
  const share = SHARE_RE.exec(pathname);
  if (share) {
    return {
      appMode: 'prototype',
      activeModule: 'workspace',
      docsTab: 'requirements',
      chatConversationId: null,
      shareLinkToken: share[1],
    };
  }
  const segments = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  // Only the module and docs-tab segments are case-insensitive; a conversation id keeps its case.
  const head = segments[0]?.toLowerCase();
  const base = { chatConversationId: null, docsTab: 'requirements' as DocsRouteTab, shareLinkToken: null };

  if (head === undefined) {
    return { ...base, appMode: 'prototype', activeModule: 'home' };
  }

  if (head === 'docs') {
    const tab: DocsRouteTab = segments[1]?.toLowerCase() === 'architecture' ? 'architecture' : 'requirements';
    return { ...base, appMode: 'docs', activeModule: 'home', docsTab: tab };
  }

  if (MODULE_SET.has(head)) {
    if (head === 'chat') {
      // Extra segments after the id are ignored.
      const id = segments[1] === undefined ? null : decodeSegment(segments[1]);
      return { ...base, appMode: 'prototype', activeModule: 'chat', chatConversationId: id || null };
    }
    return { ...base, appMode: 'prototype', activeModule: head as ModuleId };
  }

  return { ...base, appMode: 'prototype', activeModule: 'home' };
}

export function buildAppRoute(
  appMode: AppMode,
  activeModule: ModuleId,
  docsTab: DocsRouteTab,
  chatConversationId: string | null = null
): string {
  if (appMode === 'docs') {
    return `/docs/${docsTab}`;
  }
  if (activeModule === 'home') {
    return '/';
  }
  if (activeModule === 'chat' && chatConversationId) {
    return `/chat/${encodeURIComponent(chatConversationId)}`;
  }
  return `/${activeModule}`;
}
