import { describe, expect, it } from 'bun:test';
import { routeFeature, workspaceKindKey, type RouteContext } from '../access';
import { MIGRATED_MODULES } from '../migratedModules';

const KINDS = ['doc', 'sheet', 'slide', 'form', 'base'] as const;

function ctx(over: Partial<RouteContext>): RouteContext {
  return { mode: 'api', hybrid: false, capabilities: [], migrated: [], ...over };
}

describe('workspaceKindKey', () => {
  it('routes each file-kind editor to the demo door in demo mode, and stays out of the migrated list', () => {
    for (const kind of KINDS) {
      const key = workspaceKindKey(kind);
      expect(routeFeature(key, ctx({ mode: 'demo' }))).toBe('demo');
      expect(MIGRATED_MODULES).not.toContain(key);
    }
  });

  it('shows a file-kind editor on a hybrid door and hides it on a server door without hybrid', () => {
    for (const kind of KINDS) {
      const key = workspaceKindKey(kind);
      expect(routeFeature(key, ctx({ hybrid: true }))).toBe('demo');
      expect(routeFeature(key, ctx({}))).toBe('hidden');
      expect(routeFeature(key, ctx({ capabilities: [key], migrated: [key] }))).toBe('api');
    }
  });
});
