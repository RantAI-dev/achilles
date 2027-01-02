// The demo door refuses to create, duplicate or bring back a document, spreadsheet or
// presentation, and to make a document from a chat or restore an older version of one: the
// same answers, in the same order, as a server. A file, base or form keeps every way, and a
// document that already exists still opens.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { guestSpaceKey } from '../workspaceStore';
import { createDemoFetchWithStore } from '../transport';

const ORG_ID = orgFixture.id;
const LAUNCH = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
const CLOSED = ['doc', 'sheet', 'slide'] as const;

function demo(capabilities?: string[]) {
  const store = new DemoStore();
  const fetch = createDemoFetchWithStore(store, capabilities ? { capabilities } : {});
  return { store, fetch };
}

type Fetch = ReturnType<typeof demo>['fetch'];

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

function call(fetch: Fetch, cookie: string | undefined, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { ...(cookie ? { cookie, Origin: 'http://localhost:5173' } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorOf(res: Response): Promise<{ code: string; errors?: { field: string }[] }> {
  expect(res.status).toBeGreaterThanOrEqual(400);
  return ((await res.json()) as { error: { code: string; errors?: { field: string }[] } }).error;
}

async function createSpace(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/spaces', body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function grant(fetch: Fetch, cookie: string, assetId: string, email: string, role: string): Promise<void> {
  const res = await call(fetch, cookie, 'POST', `/v1/workspace/assets/${assetId}/grants`, { email, role });
  expect(res.status).toBe(201);
}

async function myDriveIds(fetch: Fetch, cookie: string): Promise<string[]> {
  const res = await call(fetch, cookie, 'GET', '/v1/workspace/assets?view=my_drive&limit=100');
  expect(res.status).toBe(200);
  return (((await res.json()) as { data: { id: string }[] }).data).map((a) => a.id);
}

/** An asset of a closed kind as a row written before the closure: created as a base, then rekinded in the store. */
async function oldAsset(store: DemoStore, fetch: Fetch, cookie: string, kind: string, title: string, spaceId?: string): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/assets', {
    kind: 'base',
    title,
    ...(spaceId ? { spaceId } : {}),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  store.workspace.assets.get(id)!.kind = kind;
  return id;
}

describe('create on the demo door', () => {
  test('a closed kind is 400 on /kind in My Drive and in a Space the caller may edit, and nothing is created', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const spaceId = await createSpace(fetch, alex, { name: 'Editable', visibility: 'company', defaultAccess: 'edit' });
    const before = await myDriveIds(fetch, alex);
    for (const kind of CLOSED) {
      for (const body of [{ kind, title: 'Plan' }, { kind, title: 'Plan', spaceId }, { kind, title: '   ' }]) {
        const res = await call(fetch, alex, 'POST', '/v1/workspace/assets', body);
        const error = await errorOf(res);
        expect(error.code).toBe('invalid_request');
        expect(error.errors?.map((e) => e.field)).toContain('/kind');
      }
    }
    expect(await myDriveIds(fetch, alex)).toEqual(before);
  });

  test('a Space the caller cannot see is 404 and a view-only Space is 403, also for a closed kind', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const hidden = await createSpace(fetch, alex, { name: 'Hidden', visibility: 'private', managerIds: [usersFixture.find((u) => u.email === 'alex@rantai.test')!.id] });
    const viewOnly = await createSpace(fetch, alex, { name: 'Read only', visibility: 'company', defaultAccess: 'view' });
    for (const kind of CLOSED) {
      expect((await errorOf(await call(fetch, maya, 'POST', '/v1/workspace/assets', { kind, title: 'Plan', spaceId: hidden }))).code).toBe('not_found');
      expect((await errorOf(await call(fetch, maya, 'POST', '/v1/workspace/assets', { kind, title: 'Plan', spaceId: viewOnly }))).code).toBe('permission_denied');
    }
  });

  test('a closed kind is still 400 on /kind without free storage, where a base gets the quota answer', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    store.workspaceFiles.orgQuotaBytes.set(ORG_ID, 0);
    expect((await errorOf(await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base', title: 'Plan' }))).code).toBe('workspace_storage_limit_reached');
    for (const kind of CLOSED) {
      const error = await errorOf(await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind, title: 'Plan' }));
      expect(error.code).toBe('invalid_request');
      expect(error.errors?.map((e) => e.field)).toContain('/kind');
    }
  });

  test('base and form can still be created', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    for (const kind of ['base', 'form']) {
      const res = await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind, title: `New ${kind}` });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { kind: string }).kind).toBe(kind);
    }
  });
});

describe('duplicate on the demo door', () => {
  test('a closed kind is 409 conflict for its owner and for a viewer with a grant, and no copy appears', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    for (const kind of CLOSED) {
      const source = await oldAsset(store, fetch, alex, kind, `Plan ${kind}`);
      await grant(fetch, alex, source, 'maya@rantai.test', 'viewer');
      const before = await myDriveIds(fetch, alex);
      for (const [who, body] of [[alex, {}], [alex, { title: '   ' }], [maya, {}]] as const) {
        const res = await call(fetch, who, 'POST', `/v1/workspace/assets/${source}/duplicate`, body);
        expect((await errorOf(res)).code).toBe('conflict');
      }
      expect(await myDriveIds(fetch, alex)).toEqual(before);
    }
  });

  test('a stranger is 404, a guest who may not copy is 403, and a trashed one is 409 asset_trashed', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    for (const kind of CLOSED) {
      const source = await oldAsset(store, fetch, alex, kind, `Plan ${kind}`);
      await grant(fetch, alex, source, 'taylor@northstar.test', 'viewer');
      expect((await errorOf(await call(fetch, maya, 'POST', `/v1/workspace/assets/${source}/duplicate`, {}))).code).toBe('not_found');
      expect((await errorOf(await call(fetch, taylor, 'POST', `/v1/workspace/assets/${source}/duplicate`, {}))).code).toBe('permission_denied');
      expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${source}/trash`, {})).status).toBe(200);
      expect((await errorOf(await call(fetch, alex, 'POST', `/v1/workspace/assets/${source}/duplicate`, {}))).code).toBe('asset_trashed');
    }
  });
});

describe('restore from Trash on the demo door', () => {
  test('a closed kind is 409 conflict and stays in Trash, a stranger is 404, a viewer without the right is 403, and purge afterwards works', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    for (const kind of CLOSED) {
      const source = await oldAsset(store, fetch, alex, kind, `Plan ${kind}`);
      await grant(fetch, alex, source, 'maya@rantai.test', 'viewer');
      expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${source}/trash`, {})).status).toBe(200);

      expect((await errorOf(await call(fetch, alex, 'POST', `/v1/workspace/assets/${source}/restore`, {}))).code).toBe('conflict');
      const held = await call(fetch, alex, 'GET', `/v1/workspace/assets/${source}`);
      expect(((await held.json()) as { trashedAt: string | null }).trashedAt).not.toBeNull();

      expect((await errorOf(await call(fetch, jordan, 'POST', `/v1/workspace/assets/${source}/restore`, {}))).code).toBe('not_found');
      expect((await errorOf(await call(fetch, maya, 'POST', `/v1/workspace/assets/${source}/restore`, {}))).code).toBe('permission_denied');

      expect((await call(fetch, alex, 'DELETE', `/v1/workspace/assets/${source}`)).status).toBe(204);
      expect((await errorOf(await call(fetch, alex, 'GET', `/v1/workspace/assets/${source}`))).code).toBe('not_found');
    }
  });

  test('a guest who owns a closed kind in a deleted Space is 403, before the refusal', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const taylorId = usersFixture.find((u) => u.email === 'taylor@northstar.test')!.id;
    const spaceId = await createSpace(fetch, alex, { name: 'Shared', visibility: 'company', defaultAccess: 'view' });
    store.workspace.guestSpaceAccess.set(guestSpaceKey(ORG_ID, spaceId, taylorId), { viewer: true, editor: true });
    const source = await oldAsset(store, fetch, alex, 'doc', 'Guest plan', spaceId);
    await grant(fetch, alex, source, 'taylor@northstar.test', 'viewer');
    store.workspace.assets.get(source)!.ownerId = taylorId;
    expect((await call(fetch, taylor, 'POST', `/v1/workspace/assets/${source}/trash`, {})).status).toBe(200);
    store.workspace.spaces.delete(spaceId);

    expect((await errorOf(await call(fetch, taylor, 'POST', `/v1/workspace/assets/${source}/restore`, {}))).code).toBe(
      'permission_denied'
    );
    expect(store.workspace.assets.get(source)!.trashedAt).not.toBeNull();
  });

  test('a base can still be restored', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const created = await call(fetch, alex, 'POST', '/v1/workspace/assets', { kind: 'base', title: 'Plan' });
    const { id } = (await created.json()) as { id: string };
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${id}/trash`, {})).status).toBe(200);
    const restored = await call(fetch, alex, 'POST', `/v1/workspace/assets/${id}/restore`, {});
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as { trashedAt: string | null }).trashedAt).toBeNull();
  });
});

describe('a document from a chat on the demo door', () => {
  test('a member gets 409 conflict whatever the body and key, in an archived chat too, and no card or file appears', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const convRes = await call(fetch, alex, 'POST', '/v1/conversations', {
      kind: 'channel',
      name: 'Launch',
      memberIds: [usersFixture.find((u) => u.email === 'maya@rantai.test')!.id, usersFixture.find((u) => u.email === 'taylor@northstar.test')!.id],
    });
    expect(convRes.status).toBe(201);
    const convId = ((await convRes.json()) as { id: string }).id;
    const url = `/v1/conversations/${convId}/docs`;
    const before = await myDriveIds(fetch, alex);

    const post = (who: string | undefined, body: unknown, key?: string) =>
      fetch(url, {
        method: 'POST',
        headers: { ...(who ? { cookie: who } : {}), 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    expect((await errorOf(await post(alex, { title: 'Plan' }, 'one-key'))).code).toBe('conflict');
    // The same key again is refused too: no key is claimed.
    expect((await errorOf(await post(alex, { title: 'Plan' }, 'one-key'))).code).toBe('conflict');
    expect((await errorOf(await post(maya, '', 'k2'))).code).toBe('conflict');
    expect((await errorOf(await post(maya, {}, 'k3'))).code).toBe('conflict');
    expect((await errorOf(await post(maya, { title: 'x'.repeat(256) }, 'k4'))).code).toBe('conflict');
    expect((await errorOf(await post(maya, { title: 'Plan' }))).code).toBe('conflict');
    expect((await errorOf(await post(maya, { title: 'Plan' }, 'not a key'))).code).toBe('conflict');

    expect((await errorOf(await post(jordan, { title: 'Plan' }, 'k5'))).code).toBe('not_found');
    expect((await errorOf(await post(taylor, { title: 'Plan' }, 'k6'))).code).toBe('permission_denied');
    const anonFetch = createDemoFetchWithStore(store, { browserSession: false });
    const anon = await anonFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k7' },
      body: JSON.stringify({ title: 'Plan' }),
    });
    expect((await errorOf(anon)).code).toBe('unauthenticated');

    expect((await call(fetch, alex, 'POST', `/v1/conversations/${convId}/archive`, {})).status).toBeLessThan(300);
    expect((await errorOf(await post(maya, { title: 'Plan' }, 'k8'))).code).toBe('conflict');

    const messages = store.chat.messagesByConversation.get(convId) ?? [];
    expect(messages.filter((m) => m.card)).toEqual([]);
    expect(await myDriveIds(fetch, alex)).toEqual(before);
  });
});

describe('restore of an older version on the demo door', () => {
  test('an editor gets 409 conflict and the version list is as it was; a stranger is 404', async () => {
    const { store, fetch } = demo(['workspace', 'docs.versions']);
    const list = async () => {
      const res = await fetch(`/v1/crdt/${LAUNCH}/versions`);
      expect(res.status).toBe(200);
      return (await res.json()) as { data: { id: string }[]; generation: number };
    };
    const before = await list();
    expect(before.data.length).toBeGreaterThan(0);
    const versionId = before.data[before.data.length - 1].id;

    const res = await fetch(`/v1/crdt/${LAUNCH}/versions/${versionId}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedGeneration: 1 }),
    });
    expect((await errorOf(res)).code).toBe('conflict');
    expect(await list()).toEqual(before);
    expect(store.auditLogs.filter((r) => r.action === 'workspace.asset_version_restored')).toEqual([]);

    // On an owned document in My Drive: a viewer is 403 and a stranger who cannot see it is 404.
    const alex = await login(fetch, 'alex@rantai.test');
    const owned = await oldAsset(store, fetch, alex, 'doc', 'Owned plan');
    const alexId = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;
    const named = store.docVersions.nameLive(owned, 'Kickoff', alexId, () => ({ createdAt: store.nowIso(), seq: store.nextSeq() }));
    await grant(fetch, alex, owned, 'maya@rantai.test', 'viewer');
    const maya = await login(fetch, 'maya@rantai.test');
    const viewerRes = await call(fetch, maya, 'POST', `/v1/crdt/${owned}/versions/${named.id}/restore`, { expectedGeneration: 1 });
    expect((await errorOf(viewerRes)).code).toBe('permission_denied');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const strangerRes = await call(fetch, jordan, 'POST', `/v1/crdt/${owned}/versions/${named.id}/restore`, { expectedGeneration: 1 });
    expect((await errorOf(strangerRes)).code).toBe('not_found');
    expect(await list()).toEqual(before);
  });
});

describe('documents that already exist on the demo door', () => {
  test('a seeded document still opens, with its state', async () => {
    const { fetch } = demo(['workspace', 'docs.versions']);
    const alex = await login(fetch, 'alex@rantai.test');
    const res = await call(fetch, alex, 'GET', `/v1/workspace/assets/${LAUNCH}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { kind: string }).kind).toBe('doc');
    expect((await fetch(`/v1/crdt/${LAUNCH}/state`)).status).toBe(200);
  });
});
