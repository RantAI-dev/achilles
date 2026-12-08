import { describe, expect, it } from 'bun:test';
import { createDemoRuntime } from '../../../demo';
import type { ApiConfig } from '../../config';
import { createAppRuntime } from '../../runtime';

const DEMO: ApiConfig = { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const API: ApiConfig = { ...DEMO, mode: 'api' };

function noFetch(): Promise<Response> {
  throw new Error('no network in this test');
}

describe('AppRuntime.mediaAdapter()', () => {
  it('returns the demo media adapter in demo mode', () => {
    const demo = createDemoRuntime();
    const runtime = createAppRuntime(DEMO, demo, { fetch: noFetch });
    expect(runtime.mediaAdapter()).toBe(demo.mediaAdapter!);
  });

  it('throws when meetings route is hidden in api mode', () => {
    const runtime = createAppRuntime(API, null, { fetch: noFetch, migrated: ['meetings'] });
    expect(() => runtime.mediaAdapter()).toThrow();
  });

  it('returns a LiveKit adapter when meetings route is api', () => {
    const runtime = createAppRuntime(API, null, { fetch: noFetch, migrated: ['meetings'] });
    runtime.setCapabilities(['meetings']);
    const adapter = runtime.mediaAdapter();
    expect(typeof adapter.connect).toBe('function');
  });
});
