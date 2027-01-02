import { describe, expect, it } from 'bun:test';
import { routeFeature, type RouteContext } from '../access';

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

  it('a capability with no key here breaks nothing', () => {
    expect(routeFeature('chat', ctx({ capabilities: ['chat', 'docs.versions'], migrated: ['chat'] }))).toBe('api');
    expect(routeFeature('chat', ctx({ capabilities: ['docs.versions'] }))).toBe('hidden');
  });

  it('matches whole keys, not prefixes', () => {
    expect(routeFeature('admin.teams', ctx({ capabilities: ['admin'], migrated: ['admin'] }))).toBe('hidden');
    expect(routeFeature('admin', ctx({ capabilities: ['admin.teams'], migrated: ['admin.teams'] }))).toBe('hidden');
  });
});
