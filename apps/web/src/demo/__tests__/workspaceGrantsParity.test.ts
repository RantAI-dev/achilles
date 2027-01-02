// Parity with the Rust server for direct asset grants (crates/achilles-workspace/src/assets/sharing.rs,
// sharing/read.rs, sharing/notify.rs, assets/view.rs, lists/query.rs and
// crates/achilles-server/src/workspace/sharing.rs). Each block names the server rule it copies, so a
// block fails while the demo answers otherwise. The contract suite (tests/contract/workspace-sharing)
// covers the HTTP surface on both targets; these cases pin what it does not reach.
import { describe, expect, test } from 'bun:test';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const idOf = (email: string): string => usersFixture.find((u) => u.email === email)!.id;
const ALEX = idOf('alex@rantai.test');
const MAYA = idOf('maya@rantai.test');
const JORDAN = idOf('jordan@rantai.test');
const TAYLOR = idOf('taylor@northstar.test');
const ORG_ID = orgFixture.id;
const ENGINEERING_TEAM = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const COMPANY_SPACE = '7a1e0000-0000-4000-8000-000000000001';
const HANDBOOK_ASSET = '7a1e0000-0000-4000-8000-000000000003';
const NORTHSTAR_BRIEF = '0db64d98-e0dd-50f0-9ef7-1ca6b4477998';
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';
const OTHER_ORG = '11111111-2222-4333-8444-555555555555';

type Fetch = ReturnType<typeof createDemoFetchWithStore>;
interface FieldErr { field: string; code: string }
interface GrantBody { id: string; subject: { type: string; id: string; displayName: string | null; email: string | null }; role: string; grantedBy: string | null; createdAt: string }
interface AssetBody { id: string; title: string; space: { id: string; name: string } | null; access: { role: string; canRename: boolean; canMove: boolean; canShare: boolean; canDuplicate: boolean } }
interface ShareNotification { kind: string; source: string; actorId: string | null; recipientId: string; target: { type: string; id: string; parentId: string | null } | null; preview: string | null; isRestricted: boolean }

function setup(): { store: DemoStore; fetch: Fetch } {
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

async function errorOf(res: Response): Promise<{ code: string; errors?: FieldErr[] }> {
  return ((await res.json()) as { error: { code: string; errors?: FieldErr[] } }).error;
}

async function createBase(fetch: Fetch, cookie: string, title: string, spaceId?: string): Promise<string> {
  const res = await call(fetch, cookie, 'POST', '/v1/workspace/assets', { kind: 'base', title, ...(spaceId ? { spaceId } : {}) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

function grantsPath(assetId: string, rest = ''): string {
  return `/v1/workspace/assets/${assetId}/grants${rest}`;
}

async function grant(fetch: Fetch, cookie: string, assetId: string, body: Record<string, unknown>): Promise<Response> {
  return call(fetch, cookie, 'POST', grantsPath(assetId), body);
}

async function grantIdOf(res: Response, status: number): Promise<string> {
  expect(res.status).toBe(status);
  return ((await res.json()) as GrantBody).id;
}

async function assetView(fetch: Fetch, cookie: string, assetId: string): Promise<AssetBody> {
  const res = await call(fetch, cookie, 'GET', `/v1/workspace/assets/${assetId}`);
  expect(res.status).toBe(200);
  return (await res.json()) as AssetBody;
}

async function listIds(fetch: Fetch, cookie: string, query: string): Promise<string[]> {
  const res = await call(fetch, cookie, 'GET', `/v1/workspace/assets?limit=100&${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { id: string }[] }).data.map((a) => a.id);
}

async function shareNotifications(fetch: Fetch, cookie: string): Promise<ShareNotification[]> {
  const res = await call(fetch, cookie, 'GET', '/v1/notifications?limit=100');
  expect(res.status).toBe(200);
  const data = ((await res.json()) as { data: ShareNotification[] }).data;
  return data.filter((n) => n.kind === 'workspace_share');
}

let groupCounter = 0;
async function createGroup(fetch: Fetch, cookie: string, memberIds: string[]): Promise<string> {
  groupCounter += 1;
  const res = await call(fetch, cookie, 'POST', '/v1/user-groups', {
    handle: `crew-${groupCounter}-${crypto.randomUUID().slice(0, 8)}`,
    name: 'Grant crew',
    memberIds,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

function trash(store: DemoStore, assetId: string): void {
  const asset = store.workspace.assets.get(assetId)!;
  asset.trashedAt = store.nowIso();
  asset.purgeAt = store.nowIso();
}

describe('order of checks: guest, then viewable, then trashed, then canShare (sharing.rs per method)', () => {
  test('a guest is refused 403 on an asset they own, but a bad body is 400 before that', async () => {
    const { fetch } = setup();
    const taylor = await login(fetch, 'taylor@northstar.test');
    const own = await createBase(fetch, taylor, 'Guest notes');

    expect((await errorOf(await call(fetch, taylor, 'GET', grantsPath(own)))).code).toBe('permission_denied');
    expect((await errorOf(await grant(fetch, taylor, own, { email: 'maya@rantai.test', role: 'viewer' }))).code).toBe('permission_denied');
    const badRole = await grant(fetch, taylor, own, { email: 'maya@rantai.test', role: 'owner' });
    expect(badRole.status).toBe(400);
    expect((await errorOf(badRole)).errors).toEqual([expect.objectContaining({ field: '/role' })]);
    const neither = await grant(fetch, taylor, own, { role: 'viewer' });
    expect(neither.status).toBe(400);
    expect((await errorOf(neither)).errors).toEqual([expect.objectContaining({ field: '/email' })]);
  });

  test('an asset the caller cannot view is 404, before the recipient is read', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Private draft');

    const res = await grant(fetch, jordan, doc, { email: 'nobody@nowhere.test', role: 'viewer' });
    expect(res.status).toBe(404);
    expect((await errorOf(res)).code).toBe('not_found');
    expect((await errorOf(await call(fetch, jordan, 'GET', grantsPath(doc)))).code).toBe('not_found');
  });

  test('a trashed asset refuses writes with 409 asset_trashed, before canShare is judged', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Old draft');
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);
    trash(store, doc);

    const byViewer = await grant(fetch, maya, doc, { email: 'jordan@rantai.test', role: 'viewer' });
    expect(byViewer.status).toBe(409);
    expect((await errorOf(byViewer)).code).toBe('asset_trashed');
    // The list is a read, not a write: the owner still reads the grants of a trashed asset.
    expect((await call(fetch, alex, 'GET', grantsPath(doc))).status).toBe(200);
  });

  test('without canShare the answer is 403 before the recipient is resolved', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Viewer draft');
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);

    const res = await grant(fetch, maya, doc, { email: 'nobody@nowhere.test', role: 'viewer' });
    expect(res.status).toBe(403);
    expect((await errorOf(res)).code).toBe('permission_denied');
  });

  test('PATCH reads the grant after the share check; DELETE reads it before', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Patch order');
    const mayaGrant = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' }), 201);
    const jordanGrant = await grantIdOf(await grant(fetch, alex, doc, { email: 'jordan@rantai.test', role: 'viewer' }), 201);
    expect(mayaGrant).not.toBe(jordanGrant);

    const patchMissing = await call(fetch, maya, 'PATCH', grantsPath(doc, `/${NO_SUCH_ID}`), { role: 'editor' });
    expect(patchMissing.status).toBe(403);
    expect((await errorOf(patchMissing)).code).toBe('permission_denied');
    expect((await call(fetch, alex, 'PATCH', grantsPath(doc, `/${NO_SUCH_ID}`), { role: 'editor' })).status).toBe(404);

    const deleteMissing = await call(fetch, maya, 'DELETE', grantsPath(doc, `/${NO_SUCH_ID}`));
    expect(deleteMissing.status).toBe(404);
    expect((await errorOf(deleteMissing)).code).toBe('not_found');
    const deleteOthers = await call(fetch, maya, 'DELETE', grantsPath(doc, `/${jordanGrant}`));
    expect(deleteOthers.status).toBe(403);
    expect((await errorOf(deleteOthers)).code).toBe('permission_denied');
  });

  test('the list reads its cursor only after the share check, and bounds its limit at 200', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Cursor order');
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);

    expect((await call(fetch, maya, 'GET', `${grantsPath(doc)}?cursor=garbage`)).status).toBe(403);
    const badCursor = await call(fetch, alex, 'GET', `${grantsPath(doc)}?cursor=garbage`);
    expect(badCursor.status).toBe(400);
    expect((await errorOf(badCursor)).errors).toEqual([expect.objectContaining({ field: '/cursor' })]);
    expect((await call(fetch, alex, 'GET', `${grantsPath(doc)}?limit=0`)).status).toBe(400);
    expect((await call(fetch, alex, 'GET', `${grantsPath(doc)}?limit=abc`)).status).toBe(400);
  });

  test('the limit is capped at 200 and read as the server parses it', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Many grants');
    for (let i = 0; i < 201; i += 1) {
      store.workspace.grants.push({
        id: crypto.randomUUID(), orgId: ORG_ID, assetId: doc, subjectType: 'group', subjectId: crypto.randomUUID(),
        role: 'viewer', grantedBy: ALEX, createdAt: store.nowIso(), seq: store.nextSeq(),
      });
    }
    const page = async (limit: string) => {
      const res = await call(fetch, alex, 'GET', `${grantsPath(doc)}?limit=${limit}`);
      return { status: res.status, body: (await res.json()) as { data: GrantBody[]; nextCursor: string | null } };
    };

    const capped = await page('999');
    expect(capped.body.data).toHaveLength(200);
    expect(capped.body.nextCursor).not.toBeNull();
    // `raw.trim().parse::<i64>()`: a plus sign and U+0085 pass, U+FEFF does not.
    expect((await page('%2B5')).body.data).toHaveLength(5);
    expect((await page('%C2%855')).body.data).toHaveLength(5);
    expect((await page('%EF%BB%BF5')).status).toBe(400);
  });

  test('a cursor holds a position and no asset, so another asset takes it', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const first = await createBase(fetch, alex, 'Cursor source');
    const second = await createBase(fetch, alex, 'Cursor target');
    for (const email of ['maya@rantai.test', 'jordan@rantai.test']) {
      expect((await grant(fetch, alex, first, { email, role: 'viewer' })).status).toBe(201);
    }
    const { nextCursor } = (await (await call(fetch, alex, 'GET', `${grantsPath(first)}?limit=1`)).json()) as { nextCursor: string };
    expect((await call(fetch, alex, 'GET', `${grantsPath(second)}?cursor=${nextCursor}`)).status).toBe(200);
  });

  test('the path ids come before the body, and its size before its type (read_json)', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Body order');
    const text = (method: string, path: string, body: string) =>
      fetch(path, { method, headers: { cookie: alex, 'Content-Type': 'text/plain' }, body });

    for (const [method, path] of [
      ['POST', grantsPath('not-a-uuid')],
      ['PATCH', grantsPath(doc, '/not-a-uuid')],
      ['PATCH', '/v1/workspace/assets/not-a-uuid'],
      ['PATCH', '/v1/workspace/spaces/not-a-uuid'],
    ]) {
      const res = await text(method, path, '{}');
      expect(res.status, `${method} ${path}`).toBe(400);
      expect((await errorOf(res)).code).toBe('invalid_request');
    }
    expect((await errorOf(await text('POST', grantsPath(doc), 'x'.repeat(17 * 1024)))).code).toBe('payload_too_large');
    expect((await errorOf(await text('POST', grantsPath(doc), '{}'))).code).toBe('unsupported_media_type');
  });

  test('a grant that names the asset owner is a conflict to delete, as every grant write is', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Changed owner');
    const grantId = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' }), 201);
    store.workspace.assets.get(doc)!.ownerId = MAYA;

    const res = await call(fetch, maya, 'DELETE', grantsPath(doc, `/${grantId}`));
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('conflict');
  });
});

describe('the role ceiling: a grant never exceeds the caller role, and grants confer no share rights (grant_ceiling, asset_view)', () => {
  test('a direct editor or commenter grantee may not share at all', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Ceiling draft');
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'editor' })).status).toBe(201);

    const view = await assetView(fetch, maya, doc);
    expect(view.access).toMatchObject({ role: 'editor', canShare: false, canRename: true });
    expect((await grant(fetch, maya, doc, { email: 'jordan@rantai.test', role: 'viewer' })).status).toBe(403);
    expect((await call(fetch, maya, 'GET', grantsPath(doc))).status).toBe(403);

    const commenterDoc = await createBase(fetch, alex, 'Commenter draft');
    expect((await grant(fetch, alex, commenterDoc, { email: 'maya@rantai.test', role: 'commenter' })).status).toBe(201);
    expect((await grant(fetch, maya, commenterDoc, { email: 'jordan@rantai.test', role: 'viewer' })).status).toBe(403);
  });

  test('a Space editor may share up to editor, even holding only a viewer grant themself', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const spaceRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Shared drafts',
      visibility: 'company',
      defaultAccess: 'edit',
    });
    expect(spaceRes.status).toBe(201);
    const spaceId = ((await spaceRes.json()) as { id: string }).id;
    const doc = await createBase(fetch, alex, 'Space draft', spaceId);

    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);
    expect((await assetView(fetch, maya, doc)).access.role).toBe('editor');
    expect((await grant(fetch, maya, doc, { email: 'jordan@rantai.test', role: 'editor' })).status).toBe(201);
  });
});

describe('access: the strongest of owner, Space and grants wins (asset_view)', () => {
  test('a commenter grant over Space viewing reads commenter; raising it reads editor', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const grantRes = await grant(fetch, alex, HANDBOOK_ASSET, { email: 'maya@rantai.test', role: 'commenter' });
    expect(grantRes.status).toBe(201);
    const grantId = ((await grantRes.json()) as GrantBody).id;

    const commented = await assetView(fetch, maya, HANDBOOK_ASSET);
    expect(commented.access).toMatchObject({ role: 'commenter', canRename: false, canDuplicate: true });
    expect(commented.space).toEqual({ id: COMPANY_SPACE, name: 'Company handbook' });

    expect((await call(fetch, alex, 'PATCH', grantsPath(HANDBOOK_ASSET, `/${grantId}`), { role: 'editor' })).status).toBe(200);
    const edited = await assetView(fetch, maya, HANDBOOK_ASSET);
    expect(edited.access).toMatchObject({ role: 'editor', canRename: true });
  });

  test('a grant of another org never counts', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Org scoped');
    store.workspace.grants.push({
      id: crypto.randomUUID(),
      orgId: OTHER_ORG,
      assetId: doc,
      subjectType: 'user',
      subjectId: MAYA,
      role: 'editor',
      grantedBy: ALEX,
      createdAt: store.nowIso(),
      seq: store.nextSeq(),
    });
    expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(404);
    expect(await listIds(fetch, maya, 'view=shared_with_me')).not.toContain(doc);
  });

  test('the fixture grant seeds as a guest viewer granted by the owner, with the Space hidden', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');

    const list = (await (await call(fetch, alex, 'GET', grantsPath(NORTHSTAR_BRIEF))).json()) as { data: GrantBody[] };
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      subject: { type: 'guest', id: TAYLOR, email: 'taylor@northstar.test' },
      role: 'viewer',
      grantedBy: ALEX,
    });

    const view = await assetView(fetch, taylor, NORTHSTAR_BRIEF);
    expect(view.access.role).toBe('viewer');
    expect(view.space).toBeNull();
  });
});

describe('group changes count at once: leaving or deleting the group ends the access (principals)', () => {
  test('a member removed from the group loses the asset on the next read', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Crew draft');
    const crew = await createGroup(fetch, alex, [MAYA]);
    expect((await grant(fetch, alex, doc, { groupId: crew, role: 'editor' })).status).toBe(201);
    expect((await assetView(fetch, maya, doc)).access.role).toBe('editor');

    expect((await call(fetch, alex, 'DELETE', `/v1/user-groups/${crew}/members/${MAYA}`)).status).toBe(204);
    expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(404);
    expect(await listIds(fetch, maya, 'view=shared_with_me')).not.toContain(doc);
  });

  test('a deleted group ends the access, and its grant row stays listed with no name', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Crew draft two');
    const crew = await createGroup(fetch, alex, [MAYA]);
    expect((await grant(fetch, alex, doc, { groupId: crew, role: 'viewer' })).status).toBe(201);
    expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(200);

    expect((await call(fetch, alex, 'DELETE', `/v1/user-groups/${crew}`)).status).toBe(204);
    expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(404);

    const list = (await (await call(fetch, alex, 'GET', grantsPath(doc))).json()) as { data: GrantBody[] };
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ subject: { type: 'group', id: crew, displayName: null, email: null } });
  });

  test('a member demoted to guest loses what the team and Space rows gave', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const leadership = '7a1e0000-0000-4000-8000-000000000002';
    const engineering = store.teams.get(ENGINEERING_TEAM)!;
    const team = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { name: 'Crew', visibility: 'team', teamId: ENGINEERING_TEAM });
    const teamSpace = ((await team.json()) as { id: string }).id;
    store.workspace.spaceMembers.push({ ...store.workspace.spaceMembers.find((m) => m.spaceId === leadership)!, userId: MAYA, role: 'member', orgAdmin: false });
    engineering.leadId = MAYA;
    const docs = [await createBase(fetch, alex, 'Private one', leadership), await createBase(fetch, alex, 'Team one', teamSpace)];
    const maya = await login(fetch, 'maya@rantai.test');
    for (const doc of docs) await assetView(fetch, maya, doc);

    store.findMembership(ORG_ID, MAYA)!.role = 'guest';
    for (const doc of docs) expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(404);
  });

  test('a guest on a group roster gets nothing from a group grant', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const doc = await createBase(fetch, alex, 'Crew draft three');
    const crew = await createGroup(fetch, alex, [MAYA]);
    // The group APIs refuse guest members, as the server's do; a roster row can still hold
    // one (the server's own tests insert it), and the grant must never reach them.
    store.directory.userGroupMembers.push({ id: crypto.randomUUID(), orgId: ORG_ID, groupId: crew, userId: TAYLOR, createdAt: store.nowIso() });
    expect((await grant(fetch, alex, doc, { groupId: crew, role: 'viewer' })).status).toBe(201);

    expect((await call(fetch, maya, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(200);
    expect((await call(fetch, taylor, 'GET', `/v1/workspace/assets/${doc}`)).status).toBe(404);
    expect(await shareNotifications(fetch, taylor)).toHaveLength(0);
  });
});

describe('notifications: a new or raised role notifies, everything else stays silent (notify.rs, workspace_source.rs)', () => {
  test('create, equal, lower and raised writes notify exactly on new and on raised', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Notify draft');
    const path = grantsPath(doc);

    const grantId = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' }), 201);
    const [first] = await shareNotifications(fetch, maya);
    expect(first).toMatchObject({
      kind: 'workspace_share',
      source: 'workspace',
      actorId: ALEX,
      recipientId: MAYA,
      preview: 'Notify draft',
      target: { type: 'asset', id: doc, parentId: null },
      isRestricted: false,
    });
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(200);
    expect(await shareNotifications(fetch, maya)).toHaveLength(1);
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'editor' })).status).toBe(200);
    expect(await shareNotifications(fetch, maya)).toHaveLength(2);
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'commenter' })).status).toBe(200);
    expect(await shareNotifications(fetch, maya)).toHaveLength(2);

    expect((await call(fetch, alex, 'PATCH', `${path}/${grantId}`, { role: 'editor' })).status).toBe(200);
    expect(await shareNotifications(fetch, maya)).toHaveLength(3);
    expect((await call(fetch, alex, 'PATCH', `${path}/${grantId}`, { role: 'editor' })).status).toBe(200);
    expect(await shareNotifications(fetch, maya)).toHaveLength(3);
    expect((await call(fetch, alex, 'DELETE', `${path}/${grantId}`)).status).toBe(204);
    expect(await shareNotifications(fetch, maya)).toHaveLength(3);

    // The grant is gone, so every row now reads restricted to maya.
    const [latest] = await shareNotifications(fetch, maya);
    expect(latest.isRestricted).toBe(true);
    expect(latest.target).toBeNull();
  });

  test('notify false silences a create, but a PATCH has no notify and still speaks on a raise', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Quiet draft');
    const grantId = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer', notify: false }), 201);
    expect(await shareNotifications(fetch, maya)).toHaveLength(0);

    expect((await call(fetch, alex, 'PATCH', grantsPath(doc, `/${grantId}`), { role: 'commenter' })).status).toBe(200);
    expect(await shareNotifications(fetch, maya)).toHaveLength(1);
  });

  test('a group grant notifies each active non-guest member except the sharer', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Crew notify');
    const crew = await createGroup(fetch, alex, [MAYA, JORDAN, ALEX]);
    store.findMembership(ORG_ID, JORDAN)!.deactivatedAt = store.nowIso();
    expect((await grant(fetch, alex, doc, { groupId: crew, role: 'viewer' })).status).toBe(201);

    expect(await shareNotifications(fetch, maya)).toHaveLength(1);
    store.findMembership(ORG_ID, JORDAN)!.deactivatedAt = null;
    const jordan = await login(fetch, 'jordan@rantai.test');
    expect(await shareNotifications(fetch, jordan)).toHaveLength(0);
    expect(await shareNotifications(fetch, alex)).toHaveLength(0);
  });

  test('the unread count drops with the grant and while the asset is trashed', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const unread = async () => ((await (await call(fetch, maya, 'GET', '/v1/notifications/unread-count')).json()) as { unreadCount: number }).unreadCount;
    const before = await unread();
    const doc = await createBase(fetch, alex, 'Counted draft');
    const grantId = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' }), 201);
    expect(await unread()).toBe(before + 1);

    trash(store, doc);
    expect(await unread()).toBe(before);
    store.workspace.assets.get(doc)!.trashedAt = null;
    expect(await unread()).toBe(before + 1);
    expect((await call(fetch, alex, 'DELETE', grantsPath(doc, `/${grantId}`))).status).toBe(204);
    expect(await unread()).toBe(before);
  });

  test('the row is hidden while the asset is trashed and readable again after', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Trash notify');
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);
    const [row] = await shareNotifications(fetch, maya);
    expect(row).toMatchObject({ isRestricted: false, target: { type: 'asset', id: doc, parentId: null } });

    trash(store, doc);
    const [hidden] = await shareNotifications(fetch, maya);
    expect(hidden.isRestricted).toBe(true);
    expect(hidden.target).toBeNull();

    const asset = store.workspace.assets.get(doc)!;
    asset.trashedAt = null;
    asset.purgeAt = null;
    const [back] = await shareNotifications(fetch, maya);
    expect(back.isRestricted).toBe(false);
  });

  test('a guest recipient is notified and can read the row while the grant stands', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const doc = await createBase(fetch, alex, 'Guest notify');
    expect((await grant(fetch, alex, doc, { email: 'taylor@northstar.test', role: 'viewer' })).status).toBe(201);
    const rows = await shareNotifications(fetch, taylor);
    expect(rows).toHaveLength(1);
    expect(rows[0].isRestricted).toBe(false);
  });
});

describe('lists: a grant shows in shared_with_me and wherever the server shows it (lists/query.rs)', () => {
  test('direct and group grants land in shared_with_me, never in my_drive', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const direct = await createBase(fetch, alex, 'Direct shared');
    const grouped = await createBase(fetch, alex, 'Group shared');
    const crew = await createGroup(fetch, alex, [MAYA]);
    expect((await grant(fetch, alex, direct, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);
    expect((await grant(fetch, alex, grouped, { groupId: crew, role: 'viewer' })).status).toBe(201);

    const shared = await listIds(fetch, maya, 'view=shared_with_me');
    expect(shared).toContain(direct);
    expect(shared).toContain(grouped);
    expect(await listIds(fetch, maya, 'view=my_drive')).not.toContain(direct);
  });

  test('the Space view carries the grant role, and shared_with_me honors a spaceId filter', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    expect((await grant(fetch, alex, HANDBOOK_ASSET, { email: 'maya@rantai.test', role: 'commenter' })).status).toBe(201);

    const inSpace = await call(fetch, maya, 'GET', `/v1/workspace/assets?view=space&spaceId=${COMPANY_SPACE}&limit=100`);
    expect(inSpace.status).toBe(200);
    const rows = ((await inSpace.json()) as { data: AssetBody[] }).data;
    expect(rows.find((a) => a.id === HANDBOOK_ASSET)?.access.role).toBe('commenter');

    const spaceRes = await call(fetch, alex, 'POST', '/v1/workspace/spaces', { name: 'Second company', visibility: 'company' });
    expect(spaceRes.status).toBe(201);
    const otherSpace = ((await spaceRes.json()) as { id: string }).id;
    expect(await listIds(fetch, maya, `view=shared_with_me&spaceId=${COMPANY_SPACE}`)).toContain(HANDBOOK_ASSET);
    expect(await listIds(fetch, maya, `view=shared_with_me&spaceId=${otherSpace}`)).not.toContain(HANDBOOK_ASSET);
  });

  test('a starred grant shows in starred only while the grant stands', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Starred shared');
    const grantId = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'viewer' }), 201);
    expect((await call(fetch, maya, 'PUT', `/v1/workspace/assets/${doc}/star`)).status).toBe(204);
    expect(await listIds(fetch, maya, 'view=starred')).toContain(doc);

    expect((await call(fetch, alex, 'DELETE', grantsPath(doc, `/${grantId}`))).status).toBe(204);
    expect(await listIds(fetch, maya, 'view=starred')).not.toContain(doc);
  });

  test('the grant list is newest first and pages by cursor', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Paging grants');
    // One clock reading for every grant: only the creation sequence can order them.
    const now = store.nowIso();
    store.nowIso = () => now;
    const crew = await createGroup(fetch, alex, []);
    for (const body of [
      { email: 'maya@rantai.test', role: 'viewer' },
      { email: 'taylor@northstar.test', role: 'viewer' },
      { groupId: crew, role: 'commenter' },
    ]) {
      expect((await grant(fetch, alex, doc, body)).status).toBe(201);
    }

    const first = (await (await call(fetch, alex, 'GET', `${grantsPath(doc)}?limit=2`)).json()) as { data: GrantBody[]; nextCursor: string | null };
    expect(first.data.map((g) => g.subject.type)).toEqual(['group', 'guest']);
    expect(first.nextCursor).not.toBeNull();
    const second = (await (await call(fetch, alex, 'GET', `${grantsPath(doc)}?limit=2&cursor=${first.nextCursor}`)).json()) as { data: GrantBody[]; nextCursor: string | null };
    expect(second.data.map((g) => g.subject.type)).toEqual(['user']);
    expect(second.nextCursor).toBeNull();
  });
});

describe('other asset routes use the grant access with no second rule set (rename, moving, duplicate)', () => {
  test('a direct editor renames a My Drive asset but cannot move it; a direct viewer may do neither', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Route draft');
    // Duplicate has a copy hook only for a file, so the asset under the routes is one.
    store.workspace.assets.get(doc)!.kind = 'file';
    const grantId = await grantIdOf(await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'editor' }), 201);

    const renamed = await call(fetch, maya, 'PATCH', `/v1/workspace/assets/${doc}`, { title: 'Renamed by editor' });
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as AssetBody).title).toBe('Renamed by editor');
    expect((await errorOf(await call(fetch, maya, 'POST', `/v1/workspace/assets/${doc}/move`, { spaceId: COMPANY_SPACE }))).code).toBe('permission_denied');
    expect((await call(fetch, maya, 'POST', `/v1/workspace/assets/${doc}/duplicate`, {})).status).toBe(201);

    expect((await call(fetch, alex, 'PATCH', grantsPath(doc, `/${grantId}`), { role: 'viewer' })).status).toBe(200);
    expect((await call(fetch, maya, 'PATCH', `/v1/workspace/assets/${doc}`, { title: 'Nope' })).status).toBe(403);
    expect((await call(fetch, maya, 'POST', `/v1/workspace/assets/${doc}/move`, { spaceId: COMPANY_SPACE })).status).toBe(403);
    // A viewer may duplicate. The copy is the viewer's own, and the grant does not come along.
    const dup = await call(fetch, maya, 'POST', `/v1/workspace/assets/${doc}/duplicate`, {});
    expect(dup.status).toBe(201);
    const copy = (await dup.json()) as AssetBody;
    expect((await call(fetch, maya, 'PATCH', `/v1/workspace/assets/${copy.id}`, { title: 'My copy' })).status).toBe(200);
    expect((await call(fetch, alex, 'GET', `/v1/workspace/assets/${copy.id}`)).status).toBe(404);
  });

  test('a direct editor in a Space renames but moves only as a Space editor', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const leadership = '7a1e0000-0000-4000-8000-000000000002';
    const doc = await createBase(fetch, alex, 'Leadership draft', leadership);
    expect((await grant(fetch, alex, doc, { email: 'maya@rantai.test', role: 'editor' })).status).toBe(201);

    expect((await call(fetch, maya, 'PATCH', `/v1/workspace/assets/${doc}`, { title: 'Renamed inside' })).status).toBe(200);
    const move = await call(fetch, maya, 'POST', `/v1/workspace/assets/${doc}/move`, { spaceId: null });
    expect(move.status).toBe(403);
    expect((await errorOf(move)).code).toBe('permission_denied');
  });
});

describe('POST a Space: teamId in capital letters is still a team id (parseUuid)', () => {
  test('POST /v1/workspace/spaces with teamId in capital letters is 201', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const res = await call(fetch, alex, 'POST', '/v1/workspace/spaces', {
      name: 'Capital team',
      visibility: 'team',
      teamId: ENGINEERING_TEAM.toUpperCase(),
    });
    expect(res.status).toBe(201);
    const space = (await res.json()) as { teamId: string | null };
    expect(space.teamId).toBe(ENGINEERING_TEAM);
  });
});
