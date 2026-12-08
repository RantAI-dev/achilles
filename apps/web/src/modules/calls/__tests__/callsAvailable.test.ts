import { describe, expect, it } from 'bun:test';
import { routeFeature, type Access, type FeatureKey, type RouteContext } from '../../../api/access';
import { callsAvailable } from '../callsAvailable';

// The access object the shell builds, with the routing rule applied to one context.
function accessFor(ctx: RouteContext): Pick<Access, 'route' | 'canAccess'> {
  const route = (key: FeatureKey) => routeFeature(key, ctx);
  return { route, canAccess: (key) => route(key) !== 'hidden' };
}

const ALL_CAPS = ['chat', 'meetings', 'calls'];

describe('callsAvailable', () => {
  it('is true on the api door when chat, meetings and calls are all backed by the server', () => {
    const access = accessFor({ mode: 'api', hybrid: false, capabilities: ALL_CAPS, migrated: ALL_CAPS });
    expect(callsAvailable(access)).toBe(true);
  });

  it('is true on the demo door, where every feature answers from the demo', () => {
    const access = accessFor({ mode: 'demo', hybrid: false, capabilities: [], migrated: [] });
    expect(callsAvailable(access)).toBe(true);
  });

  it('is false in hybrid mode when meetings has no media plane, so calls would mix two doors', () => {
    const access = accessFor({
      mode: 'api',
      hybrid: true,
      capabilities: ['chat', 'calls'],
      migrated: ['chat', 'calls', 'meetings'],
    });
    expect(callsAvailable(access)).toBe(false);
  });

  it('is false when chat is hidden, even if calls and meetings route', () => {
    const access = accessFor({ mode: 'api', hybrid: false, capabilities: ['meetings', 'calls'], migrated: ['meetings', 'calls'] });
    expect(callsAvailable(access)).toBe(false);
  });
});
