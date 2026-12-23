import { resolveSource } from '../resources/source';
import type { WorkScope } from './access';
import { getResourceExtras } from '../resources/state';

/**
 * Mirrors `source_filter_terms`: legacy `docs` maps to workspace; `base` names both the base
 * module and workspace assets of kind base; any other value is a module name.
 */
export function sourceFilterTerms(values: readonly string[]): {
  modules: string[];
  personal: boolean;
  baseAsset: boolean;
} {
  const modules: string[] = [];
  let personal = false;
  let baseAsset = false;
  for (const value of values) {
    if (value === 'personal') personal = true;
    else if (value === 'docs' || value === 'workspace') {
      if (!modules.includes('workspace')) modules.push('workspace');
    } else if (value === 'base') {
      if (!modules.includes('base')) modules.push('base');
      baseAsset = true;
    } else if (!modules.includes(value)) {
      modules.push(value);
    }
  }
  return { modules, personal, baseAsset };
}

function activeOrigin(work: WorkScope, itemId: string) {
  for (const link of getResourceExtras(work.state).links.values()) {
    if (link.itemId === itemId && link.removedAt === null && link.relation === 'origin') return link.source;
  }
  return undefined;
}

export function originChoices(work: WorkScope, itemId: string): string[] {
  const origin = activeOrigin(work, itemId);
  if (!origin) return ['personal'];
  if (!resolveSource(work, origin)) return [];
  return origin.sourceModule === 'workspace' && origin.resourceType === 'base'
    ? ['workspace', 'base']
    : [origin.sourceModule];
}

export function itemMatchesSources(work: WorkScope, itemId: string, values: readonly string[]): boolean {
  const { modules, personal, baseAsset } = sourceFilterTerms(values);
  const origin = activeOrigin(work, itemId);
  if (!origin) return personal;
  return !!resolveSource(work, origin) && (modules.includes(origin.sourceModule) || modules.includes(origin.resourceType) ||
    (baseAsset && origin.sourceModule === 'workspace' && origin.resourceType === 'base'));
}
