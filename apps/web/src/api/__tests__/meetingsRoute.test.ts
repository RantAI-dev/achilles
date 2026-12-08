// W3-6w acceptance, written by the lead before the build: the Meetings module and its host controls
// route to the server only when the server lists them, and stay on the demo in Door 1 and hybrid.
import { describe, expect, it } from 'bun:test';
import { type FeatureKey, routeFeature } from '../access';
import { expandCapabilities } from '../capabilities';
import { MIGRATED_MODULES } from '../migratedModules';

const KEYS = ['meetings', 'meetings.host'] as const satisfies readonly FeatureKey[];

describe('migrated Meetings on the server list', () => {
  const ctx = (caps: string[], hybrid = false) => ({
    mode: 'api' as const,
    hybrid,
    capabilities: expandCapabilities(caps),
    migrated: MIGRATED_MODULES,
  });

  it('lists meetings and its host controls as migrated', () => {
    for (const key of KEYS) expect(MIGRATED_MODULES).toContain(key);
  });

  it('leaves the server list unchanged', () => {
    expect(expandCapabilities(['meetings', 'meetings.host'])).toEqual(['meetings', 'meetings.host']);
  });

  it('routes both to the server when the server backs them', () => {
    for (const key of KEYS) expect(routeFeature(key, ctx(['chat', 'meetings', 'meetings.host']))).toBe('api');
  });

  it('hides them without a media plane, or keeps them on the demo in hybrid mode', () => {
    for (const key of KEYS) {
      expect(routeFeature(key, ctx(['chat']))).toBe('hidden');
      expect(routeFeature(key, ctx(['chat'], true))).toBe('demo');
    }
  });

  it('keeps Door 1 on the demo', () => {
    const demo = { mode: 'demo' as const, hybrid: false, capabilities: [], migrated: MIGRATED_MODULES };
    for (const key of KEYS) expect(routeFeature(key, demo)).toBe('demo');
  });
});
