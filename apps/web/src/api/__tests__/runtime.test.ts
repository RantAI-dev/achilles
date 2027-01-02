import { describe, expect, it } from 'bun:test';
import type { ApiConfig } from '../config';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import { createDemoRuntime } from '../../demo';
import usersFixture from '../../demo/fixtures/users.json';
import type { components } from '../schema.gen';
import { createAppRuntime, createNotifyDemo } from '../runtime';
import type { DemoNotifyDraft } from '../demoRuntimeTypes';

type MeResponse = components['schemas']['MeResponse'];

const DEMO: ApiConfig = { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };
const API: ApiConfig = { ...DEMO, mode: 'api' };
const HYBRID: ApiConfig = { ...API, hybrid: true };

const SEED_USER = usersFixture[1];
const ME_SEEDED: MeResponse = {
  user: { id: SEED_USER.id, email: 'jordan@real.example', displayName: 'Jordan Real' },
  organization: { id: '0193b2c4-0000-7000-8000-00000000000a', name: 'Real Org', role: 'admin' },
  capabilities: [],
};
const ME_NEW: MeResponse = {
  ...ME_SEEDED,
  user: { id: '0193b2c4-0000-7000-8000-0000000000ff', email: 'new@real.example', displayName: 'New Person' },
};

function noFetch(): Promise<Response> {
  throw new Error('no network in this test');
}

describe('createAppRuntime', () => {
  it('in demo mode serves the seed workspace and starts signed in', () => {
    const runtime = createAppRuntime(DEMO, createDemoRuntime(), { fetch: noFetch });
    expect(runtime.initialMe).not.toBeNull();
    expect(runtime.createDataSource(runtime.initialMe!).id).toBe(seedWorkspaceDataSource.id);
    expect(runtime.route('chat')).toBe('demo');
  });

  it('in api mode without hybrid starts signed out and builds the empty workspace', () => {
    const runtime = createAppRuntime(API, null, { fetch: noFetch });
    expect(runtime.initialMe).toBeNull();
    const source = runtime.createDataSource(ME_NEW);
    expect(source.id).toBe(`api-empty:${ME_NEW.user.id}`);
    expect(source.mode).toBe('api');
    expect(source.loadInitialSnapshot().tasks).toEqual([]);
  });

  it('in hybrid mode keeps a matching seed user and takes identity fields from /me', () => {
    const runtime = createAppRuntime(HYBRID, createDemoRuntime(), { fetch: noFetch });
    expect(runtime.initialMe).toBeNull();
    const source = runtime.createDataSource(ME_SEEDED);
    expect(source.id).toBe(`api-hybrid:${ME_SEEDED.user.id}`);
    expect(source.mode).toBe('api');
    const snap = source.loadInitialSnapshot();
    expect(snap.defaultUserId).toBe(SEED_USER.id);
    expect(snap.organization.id).toBe(ME_SEEDED.organization.id);
    expect(snap.organization.name).toBe('Real Org');
    expect(snap.tasks.length).toBeGreaterThan(0);
    const user = snap.users.find((u) => u.id === SEED_USER.id)!;
    expect(user.name).toBe('Jordan Real');
    expect(user.email).toBe('jordan@real.example');
    expect(user.orgRole).toBe('admin');
    expect(user.departmentId).toBe(SEED_USER.departmentId);
    expect(user.role).toBe(SEED_USER.role);
    expect(snap.users.length).toBe(usersFixture.length);
  });

  it('in hybrid mode appends a person the seed does not know', () => {
    const runtime = createAppRuntime(HYBRID, createDemoRuntime(), { fetch: noFetch });
    const snap = runtime.createDataSource(ME_NEW).loadInitialSnapshot();
    expect(snap.users.length).toBe(usersFixture.length + 1);
    expect(snap.defaultUserId).toBe(ME_NEW.user.id);
    expect(snap.users.find((u) => u.id === ME_NEW.user.id)?.name).toBe('New Person');
  });

  it('refuses to start without the demo runtime in demo or hybrid mode', () => {
    expect(() => createAppRuntime(DEMO, null, { fetch: noFetch })).toThrow();
    expect(() => createAppRuntime(HYBRID, null, { fetch: noFetch })).toThrow();
  });

  it('carries no document socket or document sessions', () => {
    const runtime = createAppRuntime(DEMO, createDemoRuntime(), { fetch: noFetch }) as unknown as Record<
      string,
      unknown
    >;
    expect(runtime.createDocSocket).toBeUndefined();
    expect(runtime.loadDocSessions).toBeUndefined();
    expect(runtime.loadedDocSessions).toBeUndefined();
    const demo = createDemoRuntime() as unknown as Record<string, unknown>;
    expect(demo.DocWebSocket).toBeUndefined();
  });

  it('routes by the latest capabilities', () => {
    const runtime = createAppRuntime(API, null, { fetch: noFetch, migrated: ['chat'] });
    expect(runtime.route('chat')).toBe('hidden');
    runtime.setCapabilities(['chat']);
    expect(runtime.route('chat')).toBe('api');
    runtime.setCapabilities([]);
    expect(runtime.route('chat')).toBe('hidden');
  });

  // W1-9 inverts the W1-8 assertion: chat is a migrated module, so the server's capability makes it live.
  it('uses MIGRATED_MODULES by default, so the chat capability makes chat live since W1-9', () => {
    const runtime = createAppRuntime(API, null, { fetch: noFetch });
    expect(runtime.route('chat')).toBe('hidden');
    runtime.setCapabilities(['chat']);
    expect(runtime.route('chat')).toBe('api');
  });

  it('sends auth calls to the demo transport in demo mode', async () => {
    const runtime = createAppRuntime(DEMO, createDemoRuntime(), { fetch: noFetch });
    const me = await runtime.router.auth.request<MeResponse>({ method: 'GET', path: '/v1/auth/me' });
    expect(me.user.id).toBe(usersFixture[0].id);
  });

  it('sends auth calls to the server in api mode, hybrid or not', async () => {
    for (const config of [API, HYBRID]) {
      const seen: string[] = [];
      const fetch = async (input: string) => {
        seen.push(input);
        return Response.json(ME_NEW);
      };
      const runtime = createAppRuntime(
        { ...config, apiBaseUrl: 'https://api.example.com' },
        config.hybrid ? createDemoRuntime() : null,
        { fetch }
      );
      await runtime.router.auth.request({ method: 'GET', path: '/v1/auth/me' });
      expect(seen).toEqual(['https://api.example.com/v1/auth/me']);
    }
  });
});

describe('createNotifyDemo', () => {
  const draft: DemoNotifyDraft = { recipientId: 'u1', kind: 'task_assigned', target: { type: 'task', id: 't1' } };

  it('writes only when the notifications route is demo', () => {
    const written: DemoNotifyDraft[] = [];
    createNotifyDemo(() => 'api', (d) => written.push(d))(draft);
    expect(written).toEqual([]);
    createNotifyDemo(() => 'demo', (d) => written.push(d))(draft);
    expect(written).toEqual([draft]);
  });
});
