import { describe, expect, it } from 'bun:test';
import { routeFeature, workspaceKindKey, type FeatureKey, type RouteContext } from '../access';
import { MIGRATED_MODULES } from '../migratedModules';

function ctx(over: Partial<RouteContext>): RouteContext {
  return { mode: 'api', hybrid: false, capabilities: [], migrated: [], ...over };
}

describe('routeFeature', () => {
  it('sends every feature to the demo transport in demo mode, whatever the lists say', () => {
    for (const hybrid of [false, true]) {
      expect(routeFeature('chat', ctx({ mode: 'demo', hybrid }))).toBe('demo');
      expect(routeFeature('chat', ctx({ mode: 'demo', hybrid, capabilities: ['chat'], migrated: ['chat'] }))).toBe('demo');
      expect(routeFeature('admin.teams', ctx({ mode: 'demo', hybrid }))).toBe('demo');
    }
  });

  it('is live in api mode only when the server backs it and the web migrated it', () => {
    expect(routeFeature('chat', ctx({ capabilities: ['chat'], migrated: ['chat'] }))).toBe('api');
    expect(routeFeature('chat', ctx({ hybrid: true, capabilities: ['chat'], migrated: ['chat'] }))).toBe('api');
  });

  it('hides a feature in only one of the two lists when hybrid is off', () => {
    expect(routeFeature('chat', ctx({ capabilities: ['chat'] }))).toBe('hidden');
    expect(routeFeature('chat', ctx({ migrated: ['chat'] }))).toBe('hidden');
    expect(routeFeature('chat', ctx({}))).toBe('hidden');
  });

  it('keeps an unbacked feature on the demo transport when hybrid is on', () => {
    expect(routeFeature('chat', ctx({ hybrid: true, capabilities: ['chat'] }))).toBe('demo');
    expect(routeFeature('chat', ctx({ hybrid: true, migrated: ['chat'] }))).toBe('demo');
    expect(routeFeature('search', ctx({ hybrid: true }))).toBe('demo');
  });

  it('routes each file-kind editor to the demo door in demo mode, and stays out of the migrated list', () => {
    for (const type of ['doc', 'sheet', 'slide', 'form', 'base'] as const) {
      const key: FeatureKey = workspaceKindKey(type);
      expect(routeFeature(key, ctx({ mode: 'demo' }))).toBe('demo');
      expect(MIGRATED_MODULES).not.toContain(key);
    }
  });

  it('shows a file-kind editor on a hybrid door and hides it on a server door without hybrid', () => {
    for (const type of ['doc', 'sheet', 'slide', 'form', 'base'] as const) {
      const key = workspaceKindKey(type);
      expect(routeFeature(key, ctx({ hybrid: true }))).toBe('demo');
      expect(routeFeature(key, ctx({}))).toBe('hidden');
      expect(routeFeature(key, ctx({ capabilities: [key], migrated: [key] }))).toBe('api');
    }
  });

  it('matches whole keys, not prefixes', () => {
    expect(routeFeature('admin.teams', ctx({ capabilities: ['admin'], migrated: ['admin'] }))).toBe('hidden');
    expect(routeFeature('admin', ctx({ capabilities: ['admin.teams'], migrated: ['admin.teams'] }))).toBe('hidden');
  });
});
