import type { AppMode, ModuleId } from '../types/achilles';

export type DocsRouteTab = 'requirements' | 'architecture';

export interface ParsedAppRoute {
  appMode: AppMode;
  activeModule: ModuleId;
  docsTab: DocsRouteTab;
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

export function parseAppRoute(pathname: string): ParsedAppRoute {
  const cleaned = pathname.replace(/\/+$/, '').toLowerCase();
  const segments = cleaned.split('/').filter(Boolean);

  if (segments.length === 0) {
    return { appMode: 'prototype', activeModule: 'home', docsTab: 'requirements' };
  }

  if (segments[0] === 'docs') {
    const tab: DocsRouteTab =
      segments[1] === 'architecture' ? 'architecture' : 'requirements';
    return { appMode: 'docs', activeModule: 'home', docsTab: tab };
  }

  if (MODULE_SET.has(segments[0])) {
    return {
      appMode: 'prototype',
      activeModule: segments[0] as ModuleId,
      docsTab: 'requirements',
    };
  }

  return { appMode: 'prototype', activeModule: 'home', docsTab: 'requirements' };
}

export function buildAppRoute(
  appMode: AppMode,
  activeModule: ModuleId,
  docsTab: DocsRouteTab
): string {
  if (appMode === 'docs') {
    return `/docs/${docsTab}`;
  }
  if (activeModule === 'home') {
    return '/';
  }
  return `/${activeModule}`;
}
