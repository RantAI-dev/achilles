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

/** True when the item has an active origin link matching the requested source terms. */
export function itemMatchesSources(
  work: WorkScope,
  itemId: string,
  values: readonly string[],
): boolean {
  const { modules, personal, baseAsset } = sourceFilterTerms(values);
  if (modules.length === 0 && !personal) return false;
  const origins = [...getResourceExtras(work.state).links.values()].filter(
    (link) =>
      link.itemId === itemId && link.removedAt === null && link.relation === 'origin',
  );
  if (modules.length > 0) {
    const matched = origins.some(
      (link) =>
        modules.includes(link.source.sourceModule) ||
        modules.includes(link.source.resourceType) ||
        (baseAsset &&
          link.source.sourceModule === 'workspace' &&
          link.source.resourceType === 'base'),
    );
    if (matched) return true;
  }
  return personal && origins.length === 0;
}
