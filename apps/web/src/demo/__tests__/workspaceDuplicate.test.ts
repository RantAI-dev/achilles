// Duplicate on the demo door, like WorkspaceService::duplicate_asset on the server: doc, sheet,
// slide and file are copied to the caller (in the source Space only when the caller can edit there),
// the other kinds answer 409 conflict, and the checks run not found, trashed, permission, title, kind.
// A guest keeps no copy of someone else's asset in My Drive (403, canDuplicate false); a guest who
// owns the source, and any member, are unaffected. A guest's Space standing comes only from
// explicit guest tuples (spaceRelation in workspaceAccess.ts); the viewer-only and editor guest
// cases run on both doors in tests/contract/workspace-guest-duplicate.contract.test.ts, and the
// Space cases here put the guest on an asset inside a Space through the store and a direct grant.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import { guestSpaceKey } from '../workspaceStore';

const ORG_ID = orgFixture.id;

const ALEX = usersFixture.find((u) => u.email === 'alex@rantai.test')!.id;
const MAYA = usersFixture.find((u) => u.email === 'maya@rantai.test')!.id;
const TAYLOR = usersFixture.find((u) => u.email === 'taylor@northstar.test')!.id;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

interface AssetLike {
  id: string;
  kind: string;
  title: string;
  owner: { id: string };
  space: { id: string } | null;
  isStarred: boolean;
  trashedAt: string | null;
  purgeAt: string | null;
  access: { role: string; canRename: boolean; canDuplicate: boolean };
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

function duplicate(fetch: Fetch, cookie: string, id: string, body: Record<string, unknown>): Promise<Response> {
  return call(fetch, cookie, 'POST', `/v1/workspace/assets/${id}/duplicate`, body);
}

async function errorOf(res: Response): Promise<{ code: string; message?: string; errors?: { field: string }[] }> {
  return ((await res.json()) as { error: { code: string; message?: string; errors?: { field: string }[] } }).error;
}

async function grantByEmail(fetch: Fetch, cookie: string, assetId: string, email: string, role: string): Promise<void> {
  const res = await call(fetch, cookie, 'POST', `/v1/workspace/assets/${assetId}/grants`, { email, role });
  expect(res.status).toBe(201);
}

async function fetched(fetch: Fetch, cookie: string, id: string): Promise<AssetLike> {
  const res = await call(fetch, cookie, 'GET', `/v1/workspace/assets/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as AssetLike;
}

async function myDriveIds(fetch: Fetch, cookie: string): Promise<string[]> {
  const res = await call(fetch, cookie, 'GET', '/v1/workspace/assets?view=my_drive&limit=100');
  expect(res.status).toBe(200);
  const page = (await res.json()) as { data: AssetLike[] };
  return page.data.map((asset) => asset.id);
}

async function createSpace(fetch: Fetch, cookie: string, body: Record<string, unknown>): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/spaces', body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe('POST duplicate: doc, sheet and slide are copied like the server hook does', () => {
  test('each copied kind lands as a new record owned by the caller, titled Copy of the source', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    for (const kind of ['doc', 'sheet', 'slide']) {
      const source = await createAsset(fetch, alex, { kind, title: 'Plan' });
      const res = await duplicate(fetch, alex, source.id, {});
      expect(res.status).toBe(201);
      const copy = (await res.json()) as AssetLike;
      expect(copy.id).not.toBe(source.id);
      expect(copy).toMatchObject({
        kind,
        title: 'Copy of Plan',
        owner: { id: ALEX },
        space: null,
        isStarred: false,
        trashedAt: null,
        purgeAt: null,
      });
      expect((await call(fetch, alex, 'GET', `/v1/workspace/assets/${copy.id}`)).status).toBe(200);
    }
  });

  test('form and base still answer 409 conflict', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const sources: string[] = [];
    for (const kind of ['form', 'base']) {
      sources.push((await createAsset(fetch, alex, { kind, title: 'Plan' })).id);
    }

    for (const id of sources) {
      const res = await duplicate(fetch, alex, id, {});
      expect(res.status).toBe(409);
      const error = await errorOf(res);
      expect(error.code).toBe('conflict');
      expect(error.message).toBe('This type of file cannot be copied yet.');
    }
  });

  test('a file is copied, as the server does since it has a copy hook for files', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    // The demo has no route that creates a file, so the record is a doc record with its kind changed.
    const doc = await createAsset(fetch, alex, { kind: 'doc', title: 'Scan source' });
    const fileId = crypto.randomUUID();
    store.workspace.assets.set(fileId, { ...store.workspace.assets.get(doc.id)!, id: fileId, kind: 'file' });

    const res = await duplicate(fetch, alex, fileId, {});
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    expect(copy.id).not.toBe(fileId);
    expect(copy.kind).toBe('file');
    expect(copy.title).toBe('Copy of Scan source');
  });

  test('the default title is cut to 255 characters, counted as code points', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const title = `${'a'.repeat(246)}\u{1F600}${'b'.repeat(8)}`;
    const source = await createAsset(fetch, alex, { kind: 'doc', title });
    const res = await duplicate(fetch, alex, source.id, {});
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    expect(copy.title).toBe(`Copy of ${'a'.repeat(246)}\u{1F600}`);
    expect([...copy.title]).toHaveLength(255);
  });

  test('a given title is validated like create: blank or overlong is 400 on /title', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan' });
    for (const title of ['   ', 'x'.repeat(256)]) {
      const res = await duplicate(fetch, alex, source.id, { title });
      expect(res.status).toBe(400);
      const error = await errorOf(res);
      expect(error.code).toBe('invalid_request');
      expect(error.errors?.map((e) => e.field)).toContain('/title');
    }
  });

  test('the copy lands in the source Space for its editor, in My Drive for a viewer', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const spaceRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Read only',
      visibility: 'company',
      defaultAccess: 'view',
    });
    expect(spaceRes.status).toBe(201);
    const { id: spaceId } = (await spaceRes.json()) as { id: string };
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan', spaceId });

    const ownRes = await duplicate(fetch, alex, source.id, {});
    expect(ownRes.status).toBe(201);
    const own = (await ownRes.json()) as AssetLike;
    expect(own.space?.id).toBe(spaceId);
    expect(own.owner.id).toBe(ALEX);

    const viewerRes = await duplicate(fetch, maya, source.id, { title: ' Mine ' });
    expect(viewerRes.status).toBe(201);
    const viewer = (await viewerRes.json()) as AssetLike;
    expect(viewer.title).toBe('Mine');
    expect(viewer.space).toBeNull();
    expect(viewer.owner.id).toBe(MAYA);

    const sourceRes = await call(fetch, alex, 'GET', `/v1/workspace/assets/${source.id}`);
    expect(((await sourceRes.json()) as AssetLike).title).toBe('Plan');
  });

  test('a null title copies with the default title, like the server Option', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan' });
    const res = await duplicate(fetch, alex, source.id, { title: null });
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    expect(copy.title).toBe('Copy of Plan');
  });

  test('a duplicate audits asset_created then asset_duplicated for the copy, like the server', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan' });
    const res = await duplicate(fetch, alex, source.id, {});
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    const rows = store.auditLogs.filter((row) => row.objectId === copy.id);
    expect(rows.map((row) => row.action)).toEqual(['workspace.asset_created', 'workspace.asset_duplicated']);
    expect(rows[1]?.metadata).toEqual({ sourceAssetId: source.id });
  });

  test('a trashed source answers 409 asset_trashed', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan' });
    const record = store.workspace.assets.get(source.id)!;
    const now = Date.now();
    record.trashedAt = new Date(now).toISOString();
    record.purgeAt = new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString();

    const res = await duplicate(fetch, alex, source.id, {});
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('asset_trashed');
  });

  test('a form with a blank title is 400 on /title, before the missing copy hook', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const source = await createAsset(fetch, alex, { kind: 'form', title: 'Plan' });
    const res = await duplicate(fetch, alex, source.id, { title: '   ' });
    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.code).toBe('invalid_request');
    expect(error.errors?.map((e) => e.field)).toContain('/title');
  });
});

describe('POST duplicate: a guest keeps no copy of someone else\'s asset in My Drive', () => {
  test('a guest with a direct viewer or editor grant is refused, for a copyable kind and a form', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const before = await myDriveIds(fetch, taylor);

    for (const [kind, role] of [
      ['doc', 'viewer'],
      ['doc', 'editor'],
      ['form', 'viewer'],
    ] as const) {
      const source = await createAsset(fetch, alex, { kind, title: 'Plan' });
      await grantByEmail(fetch, alex, source.id, 'taylor@northstar.test', role);
      expect((await fetched(fetch, taylor, source.id)).access.canDuplicate).toBe(false);
      const res = await duplicate(fetch, taylor, source.id, {});
      expect(res.status).toBe(403);
      expect((await errorOf(res)).code).toBe('permission_denied');
      // The refusal also wins over a blank title.
      const blank = await duplicate(fetch, taylor, source.id, { title: '   ' });
      expect(blank.status).toBe(403);
    }
    expect(await myDriveIds(fetch, taylor)).toEqual(before);
  });

  test('a guest who only reaches a Space asset by a direct grant is refused', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, { name: 'Read only', visibility: 'company', defaultAccess: 'view' });
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan', spaceId });
    await grantByEmail(fetch, alex, source.id, 'taylor@northstar.test', 'editor');

    expect((await fetched(fetch, taylor, source.id)).access.canDuplicate).toBe(false);
    const res = await duplicate(fetch, taylor, source.id, {});
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
  });

  test('a guest who owns the source duplicates into My Drive', async () => {
    const { fetch } = demo();
    const taylor = await login(fetch, 'taylor@northstar.test');
    const source = await createAsset(fetch, taylor, { kind: 'doc', title: 'Guest notes' });
    expect((await fetched(fetch, taylor, source.id)).access.canDuplicate).toBe(true);

    const res = await duplicate(fetch, taylor, source.id, {});
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    expect(copy.space).toBeNull();
    expect(copy.owner.id).toBe(TAYLOR);
    expect(await myDriveIds(fetch, taylor)).toContain(copy.id);
  });

  test('a viewer-only guest who owns an asset inside a Space cannot duplicate it into My Drive', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, { name: 'Shared', visibility: 'company', defaultAccess: 'view' });
    const seed = await createAsset(fetch, alex, { kind: 'doc', title: 'Seed' });
    const record = store.workspace.assets.get(seed.id)!;
    const ownedId = crypto.randomUUID();
    store.workspace.assets.set(ownedId, { ...record, id: ownedId, title: 'Guest in space', ownerId: TAYLOR, spaceId });
    // The guest's standing in the Space is the viewer tuple only: ownership alone does not
    // make a guest a viewer of a Space asset, and a viewer-only guest never copies a Space
    // asset into My Drive, even their own.
    store.workspace.guestSpaceAccess.set(guestSpaceKey(ORG_ID, spaceId, TAYLOR), { viewer: true, editor: false });
    const before = await myDriveIds(fetch, taylor);

    expect((await fetched(fetch, taylor, ownedId)).access.canDuplicate).toBe(false);
    const res = await duplicate(fetch, taylor, ownedId, {});
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
    expect(await myDriveIds(fetch, taylor)).toEqual(before);
  });

  test('a member with a direct viewer grant duplicates into their My Drive', async () => {
    const { fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const source = await createAsset(fetch, alex, { kind: 'doc', title: 'Plan' });
    await grantByEmail(fetch, alex, source.id, 'maya@rantai.test', 'viewer');

    expect((await fetched(fetch, maya, source.id)).access.canDuplicate).toBe(true);
    const res = await duplicate(fetch, maya, source.id, {});
    expect(res.status).toBe(201);
    const copy = (await res.json()) as AssetLike;
    expect(copy.space).toBeNull();
    expect(copy.owner.id).toBe(MAYA);
    expect(await myDriveIds(fetch, maya)).toContain(copy.id);
  });
});
