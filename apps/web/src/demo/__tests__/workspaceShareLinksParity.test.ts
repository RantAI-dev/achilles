// Parity with the Rust server for share links (crates/achilles-workspace/src/share_links/*.rs and
// crates/achilles-server/src/workspace/share_links.rs). The contract suite
// (tests/contract/workspace-share-links) covers the HTTP surface on both targets; these cases pin
// what it does not reach: the order of checks on each route, the creator's standing, the live-link
// cap on a revived link, that an open gives no lasting access, who hears `share_link.revoked`, and
// that no raw token is ever stored.
import { describe, expect, test } from 'bun:test';
import { hashShareLinkToken } from '../workspaceShareLinkAccess';
import orgFixture from '../fixtures/org.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';
import type { ServerFrame } from '../eventBus';

const idOf = (email: string): string => usersFixture.find((u) => u.email === email)!.id;
const MAYA = idOf('maya@rantai.test');
const JORDAN = idOf('jordan@rantai.test');
const TAYLOR = idOf('taylor@northstar.test');
const ORG_ID = orgFixture.id;
const ENGINEERING_SPACE = '00637132-63b1-519f-89a2-5521e22275b6';
const COMPANY_SPACE = '7a1e0000-0000-4000-8000-000000000001';
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';
const DAY_MS = 86_400_000;

type Fetch = ReturnType<typeof createDemoFetchWithStore>;
interface FieldErr { field: string; code: string }
interface LinkBody {
  id: string; token?: string; url?: string; role: string; audience: string;
  expiresAt: string | null; status?: string; createdBy: string; createdAt: string;
}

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

function linksPath(assetId: string, rest = ''): string {
  return `/v1/workspace/assets/${assetId}/share-links${rest}`;
}

const OPEN_PATH = '/v1/workspace/share-links/open';

async function makeLink(fetch: Fetch, cookie: string, assetId: string, body: Record<string, unknown> = { role: 'viewer' }): Promise<LinkBody> {
  const res = await call(fetch, cookie, 'POST', linksPath(assetId), body);
  expect(res.status).toBe(201);
  return (await res.json()) as LinkBody;
}

async function openLink(fetch: Fetch, cookie: string, token: string): Promise<Response> {
  return call(fetch, cookie, 'POST', OPEN_PATH, { token });
}

async function listLinks(fetch: Fetch, cookie: string, assetId: string, query = ''): Promise<{ data: LinkBody[]; nextCursor: string | null }> {
  const res = await call(fetch, cookie, 'GET', `${linksPath(assetId)}${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { data: LinkBody[]; nextCursor: string | null };
}

function trash(store: DemoStore, assetId: string): void {
  const asset = store.workspace.assets.get(assetId)!;
  asset.trashedAt = store.nowIso();
  asset.purgeAt = store.nowIso();
}

function expireLink(store: DemoStore, linkId: string): void {
  const link = store.workspace.shareLinks.find((l) => l.id === linkId)!;
  link.expiresAt = new Date(Date.now() - 1000).toISOString();
}

function futureExpiry(days: number): string {
  return new Date(Date.now() + days * DAY_MS).toISOString();
}

/** The `share_link.revoked` payloads one person received since subscribing. */
function collectRevoked(store: DemoStore, userId: string): { payloads: unknown[]; stop: () => void } {
  const payloads: unknown[] = [];
  const stop = store.eventBus.subscribeUser(ORG_ID, userId, (frame: ServerFrame) => {
    if (frame.type === 'event' && frame.event.type === 'share_link.revoked') payloads.push(frame.event.data);
  });
  return { payloads, stop };
}

describe('order of checks on create (HTTP fields, then guest, viewable, trashed, canShare, ceiling, expiry, cap)', () => {
  test('a bad role or audience is 400 before the guest check; a valid guest body is 403', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const doc = await createBase(fetch, alex, 'Order draft');

    const badRole = await call(fetch, taylor, 'POST', linksPath(doc), { role: 'owner' });
    expect(badRole.status).toBe(400);
    expect((await errorOf(badRole)).errors).toEqual([expect.objectContaining({ field: '/role' })]);
    const badAudience = await call(fetch, taylor, 'POST', linksPath(doc), { role: 'viewer', audience: 'everyone' });
    expect(badAudience.status).toBe(400);
    expect((await errorOf(badAudience)).errors).toEqual([expect.objectContaining({ field: '/audience' })]);
    expect((await errorOf(await call(fetch, taylor, 'POST', linksPath(doc), { role: 'viewer' }))).code).toBe('permission_denied');
    const badAsset = await call(fetch, taylor, 'POST', linksPath('not-a-uuid'), { role: 'owner' });
    expect((await errorOf(badAsset)).errors).toEqual([expect.objectContaining({ field: '/assetId' })]);
  });

  test('an unseen asset is 404; a trashed asset is 409 before canShare is judged', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Private draft');
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${doc}/grants`, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);

    expect((await errorOf(await call(fetch, maya, 'POST', linksPath('00000000-0000-4000-8000-000000000099'), { role: 'viewer' }))).code).toBe('not_found');
    trash(store, doc);
    const byViewer = await call(fetch, maya, 'POST', linksPath(doc), { role: 'viewer' });
    expect(byViewer.status).toBe(409);
    expect((await errorOf(byViewer)).code).toBe('asset_trashed');
    // The list is a read, not a write: the owner still reads a trashed asset's links.
    expect((await call(fetch, alex, 'GET', linksPath(doc))).status).toBe(200);
  });

  test('without canShare the answer is 403 before the expiry is read; bad expiry shapes are 400 on /expiresAt', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Expiry draft');
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${doc}/grants`, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);

    const past = new Date(Date.now() - 1000).toISOString();
    expect((await errorOf(await call(fetch, maya, 'POST', linksPath(doc), { role: 'viewer', expiresAt: past }))).code).toBe('permission_denied');

    const shapes = [
      'tomorrow',
      new Date(Date.now() + 2 * DAY_MS).toISOString().slice(0, 19),
      '2027-02-30T00:00:00Z',
      new Date(Date.now() + 2 * DAY_MS).toISOString().slice(0, 19) + '+16:00',
      past,
      futureExpiry(366),
    ];
    for (const expiresAt of shapes) {
      const res = await call(fetch, alex, 'POST', linksPath(doc), { role: 'viewer', expiresAt });
      expect(res.status).toBe(400);
      expect((await errorOf(res)).errors).toEqual([expect.objectContaining({ field: '/expiresAt' })]);
    }
    const accepted = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(365) });
    expect(accepted.expiresAt).toMatch(/Z$/);
  });
});

describe('order of checks on list, change and revoke', () => {
  test('the list reads its limit before the guest check and its cursor after the share check', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const doc = await createBase(fetch, alex, 'List order');
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${doc}/grants`, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);
    await makeLink(fetch, alex, doc);

    expect((await call(fetch, taylor, 'GET', `${linksPath(doc)}?limit=0`)).status).toBe(400);
    expect((await errorOf(await call(fetch, taylor, 'GET', linksPath(doc)))).code).toBe('permission_denied');
    expect((await call(fetch, maya, 'GET', `${linksPath(doc)}?cursor=garbage`)).status).toBe(403);
    const badCursor = await call(fetch, alex, 'GET', `${linksPath(doc)}?cursor=garbage`);
    expect(badCursor.status).toBe(400);
    expect((await errorOf(badCursor)).errors).toEqual([expect.objectContaining({ field: '/cursor' })]);
    expect((await call(fetch, alex, 'GET', `${linksPath(doc)}?limit=999`)).status).toBe(200);
  });

  test('change reads the expiry before the link and refuses a revoked link with 409; null role keeps the role, null expiresAt takes the date off', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Change order');
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${doc}/grants`, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);
    const link = await makeLink(fetch, alex, doc, { role: 'commenter', expiresAt: futureExpiry(30) });

    expect((await errorOf(await call(fetch, maya, 'PATCH', linksPath(doc, `/${NO_SUCH_ID}`), { role: 'viewer' }))).code).toBe('permission_denied');
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${NO_SUCH_ID}`), { expiresAt: 'tomorrow' })).status).toBe(400);
    expect((await errorOf(await call(fetch, alex, 'PATCH', linksPath(doc, `/${NO_SUCH_ID}`), { role: 'viewer' }))).code).toBe('not_found');

    const kept = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { role: null, expiresAt: null });
    expect(kept.status).toBe(200);
    const keptBody = (await kept.json()) as LinkBody;
    expect(keptBody.role).toBe('commenter');
    expect(keptBody.expiresAt).toBeNull();

    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${link.id}`))).status).toBe(204);
    const revokedPatch = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { role: 'viewer' });
    expect(revokedPatch.status).toBe(409);
    expect((await errorOf(revokedPatch)).code).toBe('conflict');
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: 'tomorrow' })).status).toBe(400);
  });

  test('revoke reads the share check before the link, as change does', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Revoke order');
    expect((await call(fetch, alex, 'POST', `/v1/workspace/assets/${doc}/grants`, { email: 'maya@rantai.test', role: 'viewer' })).status).toBe(201);

    expect((await errorOf(await call(fetch, maya, 'DELETE', linksPath(doc, `/${NO_SUCH_ID}`)))).code).toBe('permission_denied');
    expect((await errorOf(await call(fetch, alex, 'DELETE', linksPath(doc, `/${NO_SUCH_ID}`)))).code).toBe('not_found');
  });

  test('the list pages newest first by cursor', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Paging');
    const first = await makeLink(fetch, alex, doc);
    const second = await makeLink(fetch, alex, doc);
    const third = await makeLink(fetch, alex, doc);

    const page1 = await listLinks(fetch, alex, doc, '?limit=2');
    expect(page1.data.map((l) => l.id)).toEqual([third.id, second.id]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await listLinks(fetch, alex, doc, `?limit=2&cursor=${page1.nextCursor}`);
    expect(page2.data.map((l) => l.id)).toEqual([first.id]);
    expect(page2.nextCursor).toBeNull();
  });
});

describe('the creator\u2019s standing (decision 9): demoted, deactivated or removed creators lose their links', () => {
  async function creatorLink(): Promise<{ store: DemoStore; fetch: Fetch; alex: string; maya: string; doc: string; link: LinkBody }> {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Team draft', ENGINEERING_SPACE);
    // Jordan leads Engineering; the Space defaults to edit access, so he may share at editor.
    const link = await makeLink(fetch, jordan, doc, { role: 'editor' });
    return { store, fetch, alex, maya, doc, link };
  }

  test('a live creator\u2019s link lists live and opens', async () => {
    const { fetch, alex, maya, doc, link } = await creatorLink();
    expect((await listLinks(fetch, alex, doc)).data.find((l) => l.id === link.id)?.status).toBe('live');
    expect((await openLink(fetch, maya, link.token!)).status).toBe(200);
  });

  for (const [name, breakStanding] of [
    ['demoted to guest', (store: DemoStore) => { store.findMembership(ORG_ID, JORDAN)!.role = 'guest'; }],
    ['deactivated', (store: DemoStore) => { store.findMembership(ORG_ID, JORDAN)!.deactivatedAt = store.nowIso(); }],
    ['removed from the org', (store: DemoStore) => { store.memberships = store.memberships.filter((m) => m.userId !== JORDAN); }],
    ['no longer an editor on the asset\u2019s Space', (store: DemoStore) => {
      // Jordan leads Engineering, which alone makes him a Space manager: hand the team over
      // and take him off its roster, and his editor standing on the asset is gone.
      const team = store.teams.get('abba459e-8f2d-5ac3-900c-5b961a21b6ff')!;
      team.leadId = idOf('alex@rantai.test');
      store.teamMembers = store.teamMembers.filter((m) => !(m.teamId === team.id && m.userId === JORDAN));
    }],
  ] as const) {
    test(`a creator ${name} lists creator_inactive and opens as share_link_revoked`, async () => {
      const { store, fetch, alex, maya, doc, link } = await creatorLink();
      breakStanding(store);
      expect((await listLinks(fetch, alex, doc)).data.find((l) => l.id === link.id)?.status).toBe('creator_inactive');
      const opened = await openLink(fetch, maya, link.token!);
      expect(opened.status).toBe(404);
      expect((await errorOf(opened)).code).toBe('share_link_revoked');
    });
  }

  test('revoked and expired outrank creator_inactive in the list precedence', async () => {
    const { store, fetch, alex, doc, link } = await creatorLink();
    const second = await makeLink(fetch, await login(fetch, 'jordan@rantai.test'), doc);
    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${second.id}`))).status).toBe(204);
    expireLink(store, link.id);
    store.findMembership(ORG_ID, JORDAN)!.role = 'guest';
    const rows = (await listLinks(fetch, alex, doc)).data;
    expect(rows.find((l) => l.id === second.id)?.status).toBe('revoked');
    expect(rows.find((l) => l.id === link.id)?.status).toBe('expired');
  });
});

describe('the live-link cap and a revived link', () => {
  test('an expired link given a new expiry counts against the cap again; the expiry is read before the cap', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Capped draft');
    const links: LinkBody[] = [];
    for (let n = 0; n < 20; n += 1) links.push(await makeLink(fetch, alex, doc));

    expireLink(store, links[0].id);
    await makeLink(fetch, alex, doc);
    const badRevive = await call(fetch, alex, 'PATCH', linksPath(doc, `/${links[0].id}`), { expiresAt: 'tomorrow' });
    expect(badRevive.status).toBe(400);
    const revive = await call(fetch, alex, 'PATCH', linksPath(doc, `/${links[0].id}`), { expiresAt: futureExpiry(7) });
    expect(revive.status).toBe(409);
    expect((await errorOf(revive)).code).toBe('conflict');
    // A role-only change to the expired link is allowed and leaves it expired.
    const roleOnly = await call(fetch, alex, 'PATCH', linksPath(doc, `/${links[0].id}`), { role: 'editor' });
    expect(roleOnly.status).toBe(200);
    expect(((await roleOnly.json()) as LinkBody).status).toBe('expired');
  });

  test('reviving under the cap returns the link to live', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Revive draft');
    const link = await makeLink(fetch, alex, doc);
    expireLink(store, link.id);
    const revived = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: futureExpiry(7) });
    expect(revived.status).toBe(200);
    expect(((await revived.json()) as LinkBody).status).toBe('live');
  });
});

describe('an open gives no lasting access (decision 8)', () => {
  test('after opening an editor link a member still cannot read the asset, its lists or its grants', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Private draft');
    const link = await makeLink(fetch, alex, doc, { role: 'editor' });

    const opened = await openLink(fetch, jordan, link.token!);
    expect(opened.status).toBe(200);
    const body = (await opened.json()) as { asset: { access: Record<string, unknown> } };
    expect(body.asset.access.role).toBe('editor');
    expect(body.asset.access.canRename).toBe(false);
    expect(body.asset.access.canShare).toBe(false);

    expect((await errorOf(await call(fetch, jordan, 'GET', `/v1/workspace/assets/${doc}`))).code).toBe('not_found');
    const shared = await call(fetch, jordan, 'GET', '/v1/workspace/assets?view=shared_with_me&limit=100');
    expect(((await shared.json()) as { data: { id: string }[] }).data.map((a) => a.id)).not.toContain(doc);
    expect((await errorOf(await call(fetch, jordan, 'GET', linksPath(doc)))).code).toBe('not_found');
    expect((await errorOf(await call(fetch, jordan, 'GET', `/v1/workspace/assets/${doc}/grants`))).code).toBe('not_found');
    // Opening again still works: the use is recorded, nothing else is granted or taken away.
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);
  });
});

describe('share_link.revoked reaches exactly the people who opened the link', () => {
  async function openedLink(body: Record<string, unknown> = { role: 'viewer' }) {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Watched draft');
    const link = await makeLink(fetch, alex, doc, body);
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);
    const seen = { jordan: collectRevoked(store, JORDAN), maya: collectRevoked(store, MAYA) };
    return { store, fetch, alex, doc, link, seen };
  }

  test('a revoke sends one revoked event to the opener and to no one else; a second revoke sends none', async () => {
    const { fetch, alex, doc, link, seen } = await openedLink();
    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${link.id}`))).status).toBe(204);
    expect(seen.jordan.payloads).toEqual([{ shareLinkId: link.id, assetId: doc, reason: 'revoked' }]);
    expect(seen.maya.payloads).toEqual([]);
    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${link.id}`))).status).toBe(204);
    expect(seen.jordan.payloads).toHaveLength(1);
    seen.jordan.stop();
    seen.maya.stop();
  });

  test('a lowered role sends role_lowered; a raise sends nothing', async () => {
    const { fetch, alex, doc, link, seen } = await openedLink({ role: 'editor' });
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { role: 'viewer' })).status).toBe(200);
    expect(seen.jordan.payloads).toEqual([{ shareLinkId: link.id, assetId: doc, reason: 'role_lowered' }]);
    expect(seen.maya.payloads).toEqual([]);
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { role: 'editor' })).status).toBe(200);
    expect(seen.jordan.payloads).toHaveLength(1);
    seen.jordan.stop();
    seen.maya.stop();
  });

  test('an earlier expiry sends expiry_shortened; a later one sends nothing; both changes send role_lowered once', async () => {
    const { fetch, alex, doc, link, seen } = await openedLink({ role: 'editor', expiresAt: futureExpiry(30) });
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: futureExpiry(40) })).status).toBe(200);
    expect(seen.jordan.payloads).toEqual([]);
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: futureExpiry(20) })).status).toBe(200);
    expect(seen.jordan.payloads).toEqual([{ shareLinkId: link.id, assetId: doc, reason: 'expiry_shortened' }]);
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { role: 'viewer', expiresAt: futureExpiry(10) })).status).toBe(200);
    expect(seen.jordan.payloads).toEqual([
      { shareLinkId: link.id, assetId: doc, reason: 'expiry_shortened' },
      { shareLinkId: link.id, assetId: doc, reason: 'role_lowered' },
    ]);
    expect(seen.maya.payloads).toEqual([]);
    seen.jordan.stop();
    seen.maya.stop();
  });

  test('giving a link without an expiry an expiry counts as shortened', async () => {
    const { fetch, alex, doc, link, seen } = await openedLink();
    expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: futureExpiry(3) })).status).toBe(200);
    expect(seen.jordan.payloads).toEqual([{ shareLinkId: link.id, assetId: doc, reason: 'expiry_shortened' }]);
    seen.jordan.stop();
    seen.maya.stop();
  });
});

describe('no raw token is kept or returned after create', () => {
  test('the store, the audit log, the list and the events hold only the token\u2019s hash', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Token hygiene');
    const link = await makeLink(fetch, alex, doc, { role: 'editor' });
    const token = link.token!;
    expect(token).toHaveLength(43);

    const record = store.workspace.shareLinks.find((l) => l.id === link.id)!;
    expect(record.tokenHash).not.toBe(token);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(record.tokenHash).toBe(expected);
    expect(JSON.stringify(store.workspace.shareLinks)).not.toContain(token);
    expect(JSON.stringify(store.auditLogs)).not.toContain(token);

    const seen = collectRevoked(store, JORDAN);
    expect((await openLink(fetch, jordan, token)).status).toBe(200);
    const listText = await (await call(fetch, alex, 'GET', linksPath(doc))).text();
    expect(listText).not.toContain(token);
    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${link.id}`))).status).toBe(204);
    expect(JSON.stringify(seen.payloads)).not.toContain(token);
    seen.stop();
  });

  test('the hash helper matches the published SHA-256 vectors', async () => {
    expect(hashShareLinkToken('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hashShareLinkToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const long = 'token-shaped-value-'.repeat(20);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(long));
    const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(hashShareLinkToken(long)).toBe(expected);
  });
});

describe('open: audience, order and use recording', () => {
  test('a guest opens a members_and_guests link at the link\u2019s role with none of the flags; a members link is 404 even when revoked', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const doc = await createBase(fetch, alex, 'Company draft', COMPANY_SPACE);
    const members = await makeLink(fetch, alex, doc);
    const guests = await makeLink(fetch, alex, doc, { role: 'editor', audience: 'members_and_guests' });

    expect((await errorOf(await openLink(fetch, taylor, members.token!))).code).toBe('not_found');
    const opened = await openLink(fetch, taylor, guests.token!);
    expect(opened.status).toBe(200);
    const body = (await opened.json()) as { asset: { access: Record<string, unknown> } };
    expect(body.asset.access.role).toBe('editor');
    expect(body.asset.access.canShare).toBe(false);
    expect(body.asset.access.canRename).toBe(false);

    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${members.id}`))).status).toBe(204);
    // The audience check comes before the revoked check: still a plain 404 for a guest.
    expect((await errorOf(await openLink(fetch, taylor, members.token!))).code).toBe('not_found');
  });

  test('revoked outranks expired and trashed; a trashed asset alone is a plain 404', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const maya = await login(fetch, 'maya@rantai.test');
    const doc = await createBase(fetch, alex, 'Order draft');
    const revokedExpired = await makeLink(fetch, alex, doc);
    expireLink(store, revokedExpired.id);
    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${revokedExpired.id}`))).status).toBe(204);
    expect((await errorOf(await openLink(fetch, maya, revokedExpired.token!))).code).toBe('share_link_revoked');

    const trashed = await createBase(fetch, alex, 'Trashed draft');
    const live = await makeLink(fetch, alex, trashed);
    trash(store, trashed);
    expect((await errorOf(await openLink(fetch, maya, live.token!))).code).toBe('not_found');
    expect((await call(fetch, alex, 'DELETE', linksPath(trashed, `/${live.id}`))).status).toBe(409);
  });

  test('a successful open records one use row per person and link; a failed open records none', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Use draft');
    const link = await makeLink(fetch, alex, doc);

    expect((await openLink(fetch, jordan, 'A'.repeat(43))).status).toBe(404);
    expect(store.workspace.shareLinkUses).toEqual([]);
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);
    const earlier = '2026-01-01T00:00:00.000Z';
    Object.assign(store.workspace.shareLinkUses[0], { firstUsedAt: earlier, lastUsedAt: earlier });
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);
    expect(store.workspace.shareLinkUses).toHaveLength(1);
    const use = store.workspace.shareLinkUses[0];
    expect(use.linkId).toBe(link.id);
    expect(use.userId).toBe(JORDAN);
    expect(use.firstUsedAt).toBe(earlier);
    expect(use.lastUsedAt > earlier).toBe(true);
  });

  test('an open by link id parses the id, so an uppercase UUID opens as on the server', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Uppercase draft');
    const link = await makeLink(fetch, alex, doc);
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);

    const upper = await call(fetch, jordan, 'POST', OPEN_PATH, {
      linkId: link.id.toUpperCase(),
    });
    expect(upper.status).toBe(200);
  });

  test('a change is audited with the expiry as sent, null when left out', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Audit draft');
    const link = await makeLink(fetch, alex, doc);
    const sent = new Date(Date.now() + 86_400_000).toISOString().replace('Z', '+00:00');
    for (const body of [{ expiresAt: sent }, { role: 'viewer' }]) {
      expect((await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), body)).status).toBe(200);
    }
    const changes = store.auditLogs.filter((row) => row.action === 'workspace.share_link_changed');
    expect(changes.map((row) => (row.metadata as { expiresAt: unknown }).expiresAt)).toEqual([sent, null]);
  });

  test('a member of another org gets a plain 404 for this org\u2019s token', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Org draft');
    const link = await makeLink(fetch, alex, doc);
    const otherOrg = '22222222-3333-4444-8555-666666666666';
    store.orgs.set(otherOrg, { id: otherOrg, name: 'Elsewhere' });
    store.memberships.push({
      id: crypto.randomUUID(), orgId: otherOrg, userId: MAYA, role: 'member', managerId: null,
      deactivatedAt: null, createdAt: store.nowIso(), updatedAt: store.nowIso(), createdSeq: store.nextSeq(),
    });
    store.createSession('other-org-session', MAYA, otherOrg);
    const res = await call(fetch, `achilles_session=other-org-session`, 'POST', OPEN_PATH, { token: link.token });
    expect((await errorOf(res)).code).toBe('not_found');
    expect(store.workspace.shareLinkUses).toEqual([]);
    expect(TAYLOR).not.toBe(MAYA);
  });
});

describe('expiresAt: null takes the end date off; absent leaves it', () => {
  test('PATCH with expiresAt null removes the date on a live link and writes no revoked event', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'No end date draft');
    const link = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(30) });
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);
    const seen = collectRevoked(store, JORDAN);

    const res = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: null });
    expect(res.status).toBe(200);
    const body = (await res.json()) as LinkBody;
    expect(body.expiresAt).toBeNull();
    expect(body.status).toBe('live');
    expect(seen.payloads).toEqual([]);
    seen.stop();

    const changes = store.auditLogs.filter((row) => row.action === 'workspace.share_link_changed');
    const last = changes[changes.length - 1];
    const lastMeta = last.metadata as { expiresAtFrom: unknown; expiresAtTo: unknown };
    expect(lastMeta.expiresAtFrom).not.toBeNull();
    expect(lastMeta.expiresAtTo).toBeNull();
    expect(last.actorId).toBe(idOf('alex@rantai.test'));
  });

  test('PATCH without expiresAt leaves the date; PATCH with a date sets it', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Kept date draft');
    const link = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(30) });

    const absent = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { role: 'commenter' });
    expect(absent.status).toBe(200);
    expect(((await absent.json()) as LinkBody).expiresAt).toBe(link.expiresAt);

    const sixty = futureExpiry(60);
    const set = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: sixty });
    expect(set.status).toBe(200);
    expect(((await set.json()) as LinkBody).expiresAt).not.toBeNull();
  });

  test('taking the date off an expired link brings the same address back', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Revived draft');
    const link = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(30) });
    expireLink(store, link.id);
    expect((await errorOf(await openLink(fetch, jordan, link.token!))).code).toBe('share_link_expired');

    const res = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as LinkBody).status).toBe('live');
    expect((await openLink(fetch, jordan, link.token!)).status).toBe(200);
  });

  test('taking the date off a revoked link is 409 conflict and it stays revoked', async () => {
    const { fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Revoked draft');
    const link = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(30) });
    expect((await call(fetch, alex, 'DELETE', linksPath(doc, `/${link.id}`))).status).toBe(204);

    const res = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: null });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('conflict');
    expect((await errorOf(await openLink(fetch, jordan, link.token!))).code).toBe('share_link_revoked');
  });

  test('a guest and a caller who cannot share cannot take the date off', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const taylor = await login(fetch, 'taylor@northstar.test');
    const jordan = await login(fetch, 'jordan@rantai.test');
    const doc = await createBase(fetch, alex, 'Guarded draft');
    const link = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(30) });
    expireLink(store, link.id);

    const guest = await call(fetch, taylor, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: null });
    expect(guest.status).toBe(403);
    // Jordan is a member with no share right on alex's personal doc.
    const member = await call(fetch, jordan, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: null });
    expect([403, 404]).toContain(member.status);
    const stored = store.workspace.shareLinks.find((l) => l.id === link.id)!;
    expect(stored.expiresAt).not.toBeNull();
    expect((await errorOf(await openLink(fetch, alex, link.token!))).code).toBe('share_link_expired');
  });

  test('clearing a trashed asset\u2019s link is 409 asset_trashed', async () => {
    const { store, fetch } = setup();
    const alex = await login(fetch, 'alex@rantai.test');
    const doc = await createBase(fetch, alex, 'Trashed draft');
    const link = await makeLink(fetch, alex, doc, { role: 'viewer', expiresAt: futureExpiry(30) });
    trash(store, doc);

    const res = await call(fetch, alex, 'PATCH', linksPath(doc, `/${link.id}`), { expiresAt: null });
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('asset_trashed');
  });
});
