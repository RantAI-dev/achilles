// Door 1 parity for the guest Space copy rule, like WorkspaceService::move_asset on the
// server: a guest who edits a Space may duplicate someone else's asset there, but the copy
// stays in the Space (access.canMove false, moving it anywhere else is 403), and once the
// guest loses the Space the copy is unreachable (404 on read and duplicate, absent from
// Starred). A member demoted to guest sees no duplicate on an own asset in a Space they
// can no longer open. Guest Space standing comes only from guestSpaceAccess entries.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import { guestSpaceKey, starKey } from '../workspaceStore';

const idOf = (email: string): string => usersFixture.find((u) => u.email === email)!.id;
const ALEX = idOf('alex@rantai.test');
const MAYA = idOf('maya@rantai.test');
const TAYLOR = idOf('taylor@northstar.test');
const ORG_ID = orgFixture.id;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;

interface AssetLike {
  id: string;
  owner: { id: string };
  space: { id: string } | null;
  trashedAt: string | null;
  access: { role: string; canMove: boolean; canDuplicate: boolean };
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
  return res.headers.getSetCookie().find((l) => l.startsWith('achilles_session='))!.split(';')[0];
}

async function call(fetch: Fetch, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function errorOf(res: Response): Promise<{ code: string }> {
  return ((await res.json()) as { error: { code: string } }).error;
}

async function createSpace(fetch: Fetch, cookie: string, name: string, defaultAccess: string): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/spaces', { name, visibility: 'company', defaultAccess });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createBase(fetch: Fetch, cookie: string, title: string, spaceId?: string): Promise<AssetLike> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/assets', {
    kind: 'base',
    title,
    ...(spaceId ? { spaceId } : {}),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as AssetLike;
}

function move(fetch: Fetch, cookie: string, id: string, spaceId: string | null): Promise<Response> {
  return call(fetch, cookie, 'POST', `/v1/workspace/assets/${id}/move`, { spaceId });
}

function duplicate(fetch: Fetch, cookie: string, id: string): Promise<Response> {
  return call(fetch, cookie, 'POST', `/v1/workspace/assets/${id}/duplicate`, {});
}

async function listIds(fetch: Fetch, cookie: string, view: string, spaceId?: string): Promise<string[]> {
  const path = `/v1/workspace/assets?view=${view}&limit=100${spaceId ? `&spaceId=${spaceId}` : ''}`;
  const res = await call(fetch, cookie, 'GET', path);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: AssetLike[] }).data.map((asset) => asset.id);
}

async function getAsset(fetch: Fetch, cookie: string, id: string): Promise<AssetLike> {
  const res = await call(fetch, cookie, 'GET', `/v1/workspace/assets/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as AssetLike;
}

function grantGuest(store: DemoStore, spaceId: string, guestId: string): void {
  store.workspace.guestSpaceAccess.set(guestSpaceKey(ORG_ID, spaceId, guestId), { viewer: true, editor: true });
}

function revokeGuest(store: DemoStore, spaceId: string, guestId: string): void {
  store.workspace.guestSpaceAccess.delete(guestSpaceKey(ORG_ID, spaceId, guestId));
}

describe('a guest copy in a Space cannot move out and dies with Space access', () => {
  test('duplicate in, move refused with canMove false, unreachable after revocation', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, 'Shared', 'view');
    const otherSpace = await createSpace(fetch, alex, 'Elsewhere', 'view');
    grantGuest(store, spaceId, TAYLOR);
    grantGuest(store, otherSpace, TAYLOR);

    const source = await createBase(fetch, alex, 'Source', spaceId);
    // Duplicate has a copy hook only for a file, so the source is one.
    store.workspace.assets.get(source.id)!.kind = 'file';
    const dupRes = await duplicate(fetch, taylor, source.id);
    expect(dupRes.status).toBe(201);
    const copy = (await dupRes.json()) as AssetLike;
    expect(copy.space?.id).toBe(spaceId);
    expect(copy.owner.id).toBe(TAYLOR);
    expect(copy.access.canDuplicate).toBe(true);
    expect(copy.access.canMove).toBe(false);
    store.workspace.stars.add(starKey(ORG_ID, TAYLOR, copy.id));

    const toDrive = await move(fetch, taylor, copy.id, null);
    expect(toDrive.status).toBe(403);
    expect((await errorOf(toDrive)).code).toBe('permission_denied');
    const toOther = await move(fetch, taylor, copy.id, otherSpace);
    expect(toOther.status).toBe(403);
    expect((await errorOf(toOther)).code).toBe('permission_denied');
    expect((await getAsset(fetch, alex, copy.id)).space?.id).toBe(spaceId);

    // Regressions: a guest still moves their own My Drive asset into a Space they edit,
    // and a non-guest owner still moves a Space asset back to My Drive.
    const mine = await createBase(fetch, taylor, 'Mine');
    expect(mine.access.canMove).toBe(true);
    const movedIn = await move(fetch, taylor, mine.id, spaceId);
    expect(movedIn.status).toBe(200);
    expect(((await movedIn.json()) as AssetLike).space?.id).toBe(spaceId);
    const ownersDoc = await createBase(fetch, alex, 'Owner doc', spaceId);
    const movedOut = await move(fetch, alex, ownersDoc.id, null);
    expect(movedOut.status).toBe(200);
    expect(((await movedOut.json()) as AssetLike).space).toBeNull();

    revokeGuest(store, spaceId, TAYLOR);
    revokeGuest(store, otherSpace, TAYLOR);

    const read = await call(fetch, taylor, 'GET', `/v1/workspace/assets/${copy.id}`);
    expect(read.status).toBe(404);
    expect((await errorOf(read)).code).toBe('not_found');
    const dup = await duplicate(fetch, taylor, copy.id);
    expect(dup.status).toBe(404);
    expect((await errorOf(dup)).code).toBe('not_found');
    const list = await call(fetch, taylor, 'GET', `/v1/workspace/assets?view=space&spaceId=${spaceId}`);
    expect(list.status).toBe(404);
    expect((await errorOf(list)).code).toBe('not_found');
    expect(await listIds(fetch, taylor, 'starred')).not.toContain(copy.id);
    expect(await listIds(fetch, taylor, 'my_drive')).not.toContain(copy.id);
  });

  test('a member turned guest sees no duplicate on an own asset in a closed Space', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const spaceId = await createSpace(fetch, alex, 'Closed', 'edit');
    const asset = await createBase(fetch, maya, 'Mine in space', spaceId);
    expect(asset.owner.id).toBe(MAYA);
    expect(asset.access.canDuplicate).toBe(true);
    store.workspace.stars.add(starKey(ORG_ID, MAYA, asset.id));

    const membership = store.findMembership(ORG_ID, MAYA);
    expect(membership).toBeDefined();
    membership!.role = 'guest';

    const read = await call(fetch, maya, 'GET', `/v1/workspace/assets/${asset.id}`);
    expect(read.status).toBe(404);
    expect((await errorOf(read)).code).toBe('not_found');
    const dup = await duplicate(fetch, maya, asset.id);
    expect(dup.status).toBe(404);
    expect((await errorOf(dup)).code).toBe('not_found');
    expect(await listIds(fetch, maya, 'starred')).not.toContain(asset.id);
  });

  test('a guest with a direct asset grant and Space editor but no Space viewer cannot duplicate', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, 'Shared', 'view');
    const source = await createBase(fetch, alex, 'Source', spaceId);
    const grantRes = await call(fetch, alex, 'POST', `/v1/workspace/assets/${source.id}/grants`, {
      email: 'taylor@northstar.test',
      role: 'viewer',
    });
    expect(grantRes.status).toBe(201);
    // Editor on the Space without viewer on it: the direct grant lets the guest read
    // the asset, but a Space copy needs both Space relations and never lands in My Drive.
    store.workspace.guestSpaceAccess.set(guestSpaceKey(ORG_ID, spaceId, TAYLOR), { viewer: false, editor: true });
    const before = await listIds(fetch, taylor, 'my_drive');

    expect((await getAsset(fetch, taylor, source.id)).access.canDuplicate).toBe(false);
    const res = await duplicate(fetch, taylor, source.id);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
    expect(await listIds(fetch, taylor, 'my_drive')).toEqual(before);
  });

  test('a revoked guest copy stays in the Space Trash and Empty Trash purges nothing', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, 'Shared', 'view');
    grantGuest(store, spaceId, TAYLOR);
    const source = await createBase(fetch, alex, 'Source', spaceId);
    // Duplicate has a copy hook only for a file, so the source is one.
    store.workspace.assets.get(source.id)!.kind = 'file';
    const dupRes = await duplicate(fetch, taylor, source.id);
    expect(dupRes.status).toBe(201);
    const copy = (await dupRes.json()) as AssetLike;
    const trashRes = await call(fetch, taylor, 'POST', `/v1/workspace/assets/${copy.id}/trash`);
    expect(trashRes.status).toBe(200);
    expect(await listIds(fetch, taylor, 'trash')).toContain(copy.id);

    revokeGuest(store, spaceId, TAYLOR);

    expect(await listIds(fetch, taylor, 'trash')).not.toContain(copy.id);
    const emptyRes = await call(fetch, taylor, 'POST', '/v1/workspace/trash/empty');
    expect(emptyRes.status).toBe(200);
    const outcome = (await emptyRes.json()) as {
      purgedCount: number;
      skippedHeldCount: number;
      skippedRefusedCount: number;
      failedCount: number;
      hasMore: boolean;
    };
    expect(outcome.purgedCount).toBe(0);
    expect(outcome.skippedRefusedCount).toBe(0);
    expect(outcome.skippedHeldCount).toBe(0);
    expect(outcome.failedCount).toBe(0);
    expect(outcome.hasMore).toBe(false);
    const kept = await getAsset(fetch, alex, copy.id);
    expect(kept.trashedAt).not.toBeNull();
    expect(kept.space?.id).toBe(spaceId);
  });

  test("another owner's trashed asset never lists in a guest's Trash", async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, 'Shared', 'view');
    grantGuest(store, spaceId, TAYLOR);
    // Someone else's trashed asset in a Space the guest views.
    const others = await createBase(fetch, alex, 'Others trashed', spaceId);
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${others.id}/trash`)).status).toBe(200);
    // Someone else's trashed My Drive asset carrying a direct grant to the guest.
    const granted = await createBase(fetch, alex, 'Granted trashed');
    const grantRes = await call(fetch, alex, 'POST', `/v1/workspace/assets/${granted.id}/grants`, {
      email: 'taylor@northstar.test',
      role: 'viewer',
    });
    expect(grantRes.status).toBe(201);
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${granted.id}/trash`)).status).toBe(200);
    // The guest's own trashed asset.
    const mine = await createBase(fetch, taylor, 'Mine trashed');
    expect((await call(fetch, taylor, 'POST', `/v1/workspace/assets/${mine.id}/trash`)).status).toBe(200);

    const ids = await listIds(fetch, taylor, 'trash');
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(others.id);
    expect(ids).not.toContain(granted.id);
  });

  test('a guest restore of an orphaned Space asset is refused, never relocated', async () => {
    const { store, fetch } = demo();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const spaceId = await createSpace(fetch, alex, 'Shared', 'view');
    grantGuest(store, spaceId, TAYLOR);
    const source = await createBase(fetch, alex, 'Source', spaceId);
    // Duplicate has a copy hook only for a file, so the source is one.
    store.workspace.assets.get(source.id)!.kind = 'file';
    const dupRes = await duplicate(fetch, taylor, source.id);
    expect(dupRes.status).toBe(201);
    const copy = (await dupRes.json()) as AssetLike;
    expect((await call(fetch, taylor, 'POST', `/v1/workspace/assets/${copy.id}/trash`)).status).toBe(200);
    // A direct viewer grant keeps the guest's viewer standing on the copy.
    store.workspace.grants.push({
      id: crypto.randomUUID(),
      orgId: ORG_ID,
      assetId: copy.id,
      subjectType: 'guest',
      subjectId: TAYLOR,
      role: 'viewer',
      grantedBy: ALEX,
      createdAt: store.nowIso(),
      seq: store.nextSeq(),
    });
    // Orphan the copy: its Space row is gone.
    store.workspace.spaces.delete(spaceId);

    const res = await call(fetch, taylor, 'POST', `/v1/workspace/assets/${copy.id}/restore`);
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
    const record = store.workspace.assets.get(copy.id)!;
    expect(record.spaceId).toBe(spaceId);
    expect(record.trashedAt).not.toBeNull();
  });
});
