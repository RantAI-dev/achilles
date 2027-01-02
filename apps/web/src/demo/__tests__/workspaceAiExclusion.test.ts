// Per-file AI exclusion on the demo door, mirroring the server's
// PATCH /v1/workspace/assets/{assetId}/ai-exclusion: an org owner or admin who can already
// view the asset toggles the flag (audited only on change); a caller who cannot view the
// asset reads 404 with no admin bypass, a non-admin viewer 403, a trashed asset 409.
// Every asset answer carries aiExcluded and a spaceScope that never names a Space the
// caller cannot view, and a duplicate of an excluded file stays excluded.
import { describe, expect, test } from 'bun:test';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

interface AssetLike {
  id: string;
  kind: string;
  title: string;
  space: { id: string; name: string } | null;
  aiExcluded: boolean;
  spaceScope: string;
  trashedAt: string | null;
}

function demo(): { store: DemoStore; fetch: Fetch } {
  const store = new DemoStore();
  return { store, fetch: createDemoFetchWithStore(store, { browserSession: false }) };
}

async function login(fetch: Fetch, email: string): Promise<string> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'anything' }),
  });
  expect(res.status).toBe(200);
  const line = res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='));
  return line!.split(';')[0];
}

async function call(fetch: Fetch, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createAsset(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<AssetLike> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/assets', body);
  expect(res.status).toBe(201);
  return (await res.json()) as AssetLike;
}

async function fetched(fetch: Fetch, cookie: string, id: string): Promise<AssetLike> {
  const res = await call(fetch, cookie, 'GET', `/v1/workspace/assets/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as AssetLike;
}

function patchAi(fetch: Fetch, cookie: string, id: string, body: unknown): Promise<Response> {
  return call(fetch, cookie, 'PATCH', `/v1/workspace/assets/${id}/ai-exclusion`, body);
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

async function grantByEmail(fetch: Fetch, cookie: string, assetId: string, email: string, role: string): Promise<void> {
  const res = await call(fetch, cookie, 'POST', `/v1/workspace/assets/${assetId}/grants`, { email, role });
  expect(res.status).toBe(201);
}

function exclusionAudits(store: DemoStore): { metadata?: Record<string, unknown> }[] {
  return store.auditLogs.filter((row) => row.action === 'workspace.asset_ai_exclusion_updated');
}

describe('PATCH ai-exclusion on the demo door', () => {
  test('defaults to false and toggles with one audit per change', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Plan' });
    expect(asset).toMatchObject({ aiExcluded: false, spaceScope: 'my_drive' });

    const on = await patchAi(fetch, alex, asset.id, { aiExcluded: true });
    expect(on.status).toBe(200);
    expect(((await on.json()) as AssetLike).aiExcluded).toBe(true);
    expect(exclusionAudits(store)).toHaveLength(1);
    expect(exclusionAudits(store)[0].metadata).toEqual({ from: false, to: true });

    // Idempotent: the same value writes no second audit row.
    const again = await patchAi(fetch, alex, asset.id, { aiExcluded: true });
    expect(again.status).toBe(200);
    expect(exclusionAudits(store)).toHaveLength(1);

    const off = await patchAi(fetch, alex, asset.id, { aiExcluded: false });
    expect(off.status).toBe(200);
    expect(((await off.json()) as AssetLike).aiExcluded).toBe(false);
    expect(exclusionAudits(store)[1].metadata).toEqual({ from: true, to: false });
    expect((await fetched(fetch, alex, asset.id)).aiExcluded).toBe(false);
  });

  test('an admin who cannot view the asset gets 404, trashed or not (no admin bypass)', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const chris = await login(fetch, 'chris@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Private plan' });

    const res = await patchAi(fetch, chris, asset.id, { aiExcluded: true });
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('not_found');
    expect((await fetched(fetch, alex, asset.id)).aiExcluded).toBe(false);
  });

  test('a non-admin viewer gets 403', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Shared plan' });
    await grantByEmail(fetch, alex, asset.id, 'jordan@rantai.test', 'viewer');

    const res = await patchAi(fetch, jordan, asset.id, { aiExcluded: true });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('permission_denied');
  });

  test('a trashed asset answers 409 asset_trashed', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Old plan' });
    const trashed = await call(fetch, alex, 'POST', `/v1/workspace/assets/${asset.id}/trash`);
    expect(trashed.status).toBe(200);

    const res = await patchAi(fetch, alex, asset.id, { aiExcluded: true });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('asset_trashed');
  });

  test('rejects a missing, non-boolean or unknown field with 400', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Plan' });
    for (const body of [{}, { aiExcluded: 'yes' }, { aiExcluded: null }, { aiExcluded: true, extra: 1 }]) {
      const res = await patchAi(fetch, alex, asset.id, body);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('invalid_request');
    }
    expect((await fetched(fetch, alex, asset.id)).aiExcluded).toBe(false);
  });

  test('a duplicate of an excluded file stays excluded', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Plan' });
    store.workspace.assets.get(asset.id)!.kind = 'file';
    await patchAi(fetch, alex, asset.id, { aiExcluded: true });

    const res = await call(fetch, alex, 'POST', `/v1/workspace/assets/${asset.id}/duplicate`, {});
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    expect(copy.aiExcluded).toBe(true);
    expect((await fetched(fetch, alex, copy.id)).aiExcluded).toBe(true);
  });

  test('trash and restore preserve the flag', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const asset = await createAsset(fetch, alex, { kind: 'base', title: 'Plan' });
    await patchAi(fetch, alex, asset.id, { aiExcluded: true });

    const trashed = await call(fetch, alex, 'POST', `/v1/workspace/assets/${asset.id}/trash`);
    expect(((await trashed.json()) as AssetLike).aiExcluded).toBe(true);
    const restored = await call(fetch, alex, 'POST', `/v1/workspace/assets/${asset.id}/restore`);
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as AssetLike).aiExcluded).toBe(true);
  });

  test('the seeded HR exclusion survives seeding, and its duplicate is refused', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const hr = await fetched(fetch, alex, '8c8ec940-719b-5212-a287-45babe110307');
    expect(hr.aiExcluded).toBe(true);

    const res = await call(fetch, alex, 'POST', `/v1/workspace/assets/${hr.id}/duplicate`, {});
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect((await fetched(fetch, alex, hr.id)).aiExcluded).toBe(true);
  });

  test('spaceScope: my_drive, visible_space, and hidden_space without leaking the Space', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');

    const mine = await createAsset(fetch, alex, { kind: 'base', title: 'Mine' });
    expect(mine).toMatchObject({ space: null, spaceScope: 'my_drive' });

    const spaceRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Vault',
      visibility: 'private',
      defaultAccess: 'view',
    });
    expect(spaceRes.status).toBe(201);
    const spaceId = ((await spaceRes.json()) as { id: string }).id;
    const inside = await createAsset(fetch, alex, { kind: 'base', title: 'Inside', spaceId });
    expect(inside.spaceScope).toBe('visible_space');
    expect(inside.space?.id).toBe(spaceId);

    await grantByEmail(fetch, alex, inside.id, 'jordan@rantai.test', 'viewer');
    const asJordan = await call(fetch, jordan, 'GET', `/v1/workspace/assets/${inside.id}`);
    expect(asJordan.status).toBe(200);
    const text = await asJordan.text();
    const view = JSON.parse(text) as AssetLike;
    expect(view.space).toBeNull();
    expect(view.spaceScope).toBe('hidden_space');
    expect(text).not.toContain(spaceId);
    expect(text).not.toContain('Vault');
  });
});
