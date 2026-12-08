// Web calls acceptance, written by the lead before the build: calls route to the server only when the
// server lists them (it lists `calls` exactly when it lists `meetings`), and stay on the demo in Door 1
// and hybrid.
import { describe, expect, it } from 'bun:test';
import { type FeatureKey, routeFeature } from '../access';
import { expandCapabilities } from '../capabilities';
import { MIGRATED_MODULES } from '../migratedModules';

const KEY = 'calls' as const satisfies FeatureKey;

describe('migrated calls on the server list', () => {
  const ctx = (caps: string[], hybrid = false) => ({
    mode: 'api' as const,
    hybrid,
    capabilities: expandCapabilities(caps),
    migrated: MIGRATED_MODULES,
  });

  it('lists calls as migrated', () => {
    expect(MIGRATED_MODULES).toContain(KEY);
  });

  it('leaves the server list unchanged', () => {
    expect(expandCapabilities(['meetings', 'calls'])).toEqual(['meetings', 'calls']);
  });

  it('routes calls to the server when the server backs them', () => {
    expect(routeFeature(KEY, ctx(['chat', 'meetings', 'meetings.host', 'calls']))).toBe('api');
  });

  it('hides calls without a media plane, or keeps them on the demo in hybrid mode', () => {
    expect(routeFeature(KEY, ctx(['chat']))).toBe('hidden');
    expect(routeFeature(KEY, ctx(['chat'], true))).toBe('demo');
  });

  it('keeps Door 1 on the demo', () => {
    const demo = { mode: 'demo' as const, hybrid: false, capabilities: [], migrated: MIGRATED_MODULES };
    expect(routeFeature(KEY, demo)).toBe('demo');
  });
});
