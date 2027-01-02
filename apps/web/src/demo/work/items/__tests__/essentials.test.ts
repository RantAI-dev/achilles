import { describe, expect, test } from 'bun:test';
import { createDemoFetchWithStore } from '../../../transport';
import { DemoStore } from '../../../store';
import { computeSha256Hex } from '../../../handlers/blobs';
import { ensureWorkState, seedProject } from './harness';

interface TestUser {
  userId: string;
  orgId: string;
  cookie: string;
  api: (method: string, path: string, body?: unknown, key?: string | null) => Promise<Response>;
}

async function createEnv() {
  const store = new DemoStore();
  const demoFetch = createDemoFetchWithStore(store);
  const fixtures = store.contractFixtures();
  const orgId = await fixtures.createOrg('Essentials Org');

  async function addUser(role: 'owner' | 'admin' | 'member' | 'guest', displayName?: string): Promise<TestUser> {
    const u = await fixtures.createUser({ orgId, role });
    if (displayName) {
      const rec = store.users.get(u.userId);
      if (rec) rec.displayName = displayName;
    }
    const token = `sess-${u.userId}`;
    store.createSession(token, u.userId, orgId);
    const cookie = `achilles_session=${token}`;
    return {
      userId: u.userId,
      orgId,
      cookie,
      api: (method, path, body, key) => {
        const headers: Record<string, string> = {
          cookie,
          'x-request-id': `req-${Math.random().toString(36).slice(2)}`,
        };
        if (body !== undefined) headers['content-type'] = 'application/json';
        const idem = key === undefined ? crypto.randomUUID() : key;
        if (idem !== null) headers['Idempotency-Key'] = idem;
        return demoFetch(path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      },
    };
  }

  return { store, demoFetch, fixtures, orgId, addUser };
}

async function readJson<T>(res: Response, status: number): Promise<T> {
  expect(res.status).toBe(status);
  return (await res.json()) as T;
}

function pngBytes(width: number, height: number): Uint8Array {
  const out = new Uint8Array(24);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  out.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(out.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return out;
}

async function uploadReadyPng(
  demoFetch: ReturnType<typeof createDemoFetchWithStore>,
  user: TestUser,
  width = 320,
  height = 240,
): Promise<string> {
  const bytes = pngBytes(width, height);
  const sha256 = await computeSha256Hex(bytes);
  const initRes = await user.api('POST', '/v1/blobs', {
    filename: 'shot.png',
    contentType: 'image/png',
    sizeBytes: bytes.byteLength,
    sha256,
  });
  const init = await readJson<{
    blob: { id: string };
    upload: { url: string; headers: Array<{ name: string; value: string }> };
  }>(initRes, 201);
  const headers: Record<string, string> = {};
  for (const h of init.upload.headers) headers[h.name] = h.value;
  const putRes = await demoFetch(init.upload.url, { method: 'PUT', headers, body: bytes });
  expect(putRes.status).toBe(200);
  const doneRes = await user.api('POST', `/v1/blobs/${init.blob.id}/complete`, {});
  expect(doneRes.status).toBe(200);
  return init.blob.id;
}

type ItemDetail = {
  id: string;
  key: string;
  title: string;
  assigneeId: string | null;
  version: number;
  updatedAt: string;
};

type NotificationRow = {
  id: string;
  source: string;
  kind: string;
  actorId: string | null;
  preview: string | null;
  target: { type: string; id: string; parentId: string | null } | null;
  isRestricted: boolean;
  count: number;
};

describe('work daily essentials demo unit tests', () => {
  test('bulk edit sends one work_assigned per person using first really-assigned request item and skips archived', async () => {
    const env = await createEnv();
    const o = await env.addUser('owner', 'Owner');
    const m = await env.addUser('member', 'Member');
    const x = await env.addUser('member', 'Other');
    const proj = seedProject(env.store, env.orgId, { leadId: o.userId, visibility: 'company' });

    const create = async (title: string, assigneeId: string | null) =>
      readJson<ItemDetail>(
        await o.api('POST', '/v1/work-items', {
          title,
          typeKey: 'task',
          projectId: proj.id,
          assigneeId,
        }),
        201,
      );

    const alreadyAssigned = await create('Already theirs', m.userId);
    const firstNew = await create('First new', null);
    const secondNew = await create('Second new', x.userId);
    const thirdNew = await create('Third new', null);

    // Clear initial creation notification on alreadyAssigned.
    env.store.notifications.reset();

    // Request order puts alreadyAssigned first, then secondNew, then firstNew.
    // The first item of the request REALLY assigned to m is secondNew!
    await readJson(
      await o.api('POST', '/v1/work-items/bulk-edit', {
        targets: [
          { id: alreadyAssigned.id, expectedVersion: alreadyAssigned.version },
          { id: secondNew.id, expectedVersion: secondNew.version },
          { id: firstNew.id, expectedVersion: firstNew.version },
        ],
        changes: { assigneeId: m.userId },
      }),
      200,
    );

    const notifPage = await readJson<{ data: NotificationRow[] }>(
      await m.api('GET', '/v1/notifications'),
      200,
    );
    const workNotifs = notifPage.data.filter((n) => n.source === 'work');
    expect(workNotifs).toHaveLength(1);
    expect(workNotifs[0]).toMatchObject({
      kind: 'work_assigned',
      actorId: o.userId,
      target: { type: 'work_item', id: secondNew.id, parentId: null },
      preview: `${secondNew.key} Second new and 1 more`,
    });

    // Bulk edit assigning only ONE really-changed item looks like a normal assignment.
    env.store.notifications.reset();
    await readJson(
      await o.api('POST', '/v1/work-items/bulk-edit', {
        targets: [
          { id: alreadyAssigned.id, expectedVersion: alreadyAssigned.version + 1 },
          { id: thirdNew.id, expectedVersion: thirdNew.version },
        ],
        changes: { assigneeId: m.userId },
      }),
      200,
    );
    const singlePage = await readJson<{ data: NotificationRow[] }>(
      await m.api('GET', '/v1/notifications'),
      200,
    );
    expect(singlePage.data).toHaveLength(1);
    expect(singlePage.data[0]!.target?.id).toBe(thirdNew.id);
    expect(singlePage.data[0]!.preview).toBe(`${thirdNew.key} Third new`);

    // Archiving by the same bulk edit sends nothing.
    env.store.notifications.reset();
    const toArchive = await create('Archive me', null);
    await readJson(
      await o.api('POST', '/v1/work-items/bulk-edit', {
        targets: [{ id: toArchive.id, expectedVersion: toArchive.version }],
        changes: { assigneeId: m.userId, isArchived: true },
      }),
      200,
    );
    const archivePage = await readJson<{ data: NotificationRow[] }>(
      await m.api('GET', '/v1/notifications'),
      200,
    );
    expect(archivePage.data).toHaveLength(0);

    // Self-assign in bulk sends nothing.
    const selfItem = await create('Self item', null);
    await readJson(
      await o.api('POST', '/v1/work-items/bulk-edit', {
        targets: [{ id: selfItem.id, expectedVersion: selfItem.version }],
        changes: { assigneeId: o.userId },
      }),
      200,
    );
    const ownerPage = await readJson<{ data: NotificationRow[] }>(
      await o.api('GET', '/v1/notifications'),
      200,
    );
    expect(ownerPage.data).toHaveLength(0);
  });

  test('guest mentions only allow candidate list people and return identical errors for refused ids', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const reporter = await env.addUser('member', 'Alice Reporter');
    const watcher = await env.addUser('member', 'Cara%Watcher');
    const commenter = await env.addUser('member', 'Dan_Commenter');
    const bystander = await env.addUser('member', 'Eve Bystander');
    const outsider = await env.addUser('member', 'Frank Outsider');
    const inactive = await env.addUser('member', 'Grace Inactive');
    const guest = await env.addUser('guest', 'Hank Guest');
    await env.fixtures.setMembership(env.orgId, inactive.userId, { deactivated: true });

    const proj = seedProject(env.store, env.orgId, {
      leadId: owner.userId,
      visibility: 'private',
      memberIds: [
        reporter.userId,
        watcher.userId,
        commenter.userId,
        bystander.userId,
        inactive.userId,
        guest.userId,
      ],
    });

    // Assign item to guest so guest can comment on it.
    const item = await readJson<ItemDetail>(
      await reporter.api('POST', '/v1/work-items', {
        title: 'Guest discuss',
        typeKey: 'task',
        projectId: proj.id,
        assigneeId: guest.userId,
      }),
      201,
    );
    await readJson(
      await reporter.api('PUT', `/v1/work-items/${item.id}/watchers`, { userIds: [watcher.userId] }),
      200,
    );
    await readJson(
      await commenter.api('POST', `/v1/work-items/${item.id}/comments`, { body: 'Hi from Dan' }),
      201,
    );

    // Guest candidates show ONLY reporter, watcher, commenter (not self, not bystander, not owner, not outsider, not inactive).
    const guestCandidates = await readJson<{
      data: Array<{ id: string; displayName: string; isGuest: boolean }>;
      nextCursor: string | null;
    }>(await guest.api('GET', `/v1/work-items/${item.id}/mention-candidates`), 200);
    expect(guestCandidates.data.map((c) => c.id)).toEqual([
      reporter.userId,
      watcher.userId,
      commenter.userId,
    ]);

    // Guest can mention reporter, watcher, and commenter.
    const okComment = await readJson<{ mentionIds: string[] }>(
      await guest.api('POST', `/v1/work-items/${item.id}/comments`, {
        body: 'Ping team',
        mentionIds: [reporter.userId, watcher.userId, commenter.userId],
      }),
      201,
    );
    expect(okComment.mentionIds).toEqual([reporter.userId, watcher.userId, commenter.userId]);

    // As on the server, naming yourself is allowed; nobody is notified of their own comment.
    const selfMention = await guest.api('POST', `/v1/work-items/${item.id}/comments`, {
      body: 'Note to self',
      mentionIds: [guest.userId],
    });
    expect(selfMention.status).toBe(201);

    // Refused ids for guest: readable bystander, outsider, inactive, unknown UUID -> IDENTICAL error!
    const refusedIds = [bystander.userId, outsider.userId, inactive.userId, crypto.randomUUID()];
    const errorShapes: Array<{ code: string; field: string; fieldCode: string; message: string }> = [];
    for (const badId of refusedIds) {
      const res = await guest.api('POST', `/v1/work-items/${item.id}/comments`, {
        body: 'Nope',
        mentionIds: [badId],
      });
      const err = await readJson<{
        error: { code: string; errors: Array<{ field: string; code: string; message: string }> };
      }>(res, 400);
      errorShapes.push({
        code: err.error.code,
        field: err.error.errors[0]!.field,
        fieldCode: err.error.errors[0]!.code,
        message: err.error.errors[0]!.message,
      });
    }
    for (const shape of errorShapes) {
      expect(shape).toEqual(errorShapes[0]!);
      expect(shape.field).toBe('/mentionIds');
    }

    // Literal `%` search and pagination for non-guest reporter.
    const pct = await readJson<{ data: Array<{ id: string }> }>(
      await reporter.api('GET', `/v1/work-items/${item.id}/mention-candidates?q=${encodeURIComponent('%')}`),
      200,
    );
    expect(pct.data.map((c) => c.id)).toEqual([watcher.userId]);

    const visited: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = `/v1/work-items/${item.id}/mention-candidates?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page: { data: Array<{ id: string }>; nextCursor: string | null } = await readJson(
        await reporter.api('GET', q),
        200,
      );
      visited.push(...page.data.map((c) => c.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(visited).toContain(bystander.userId);
    expect(visited).toContain(guest.userId);
    expect(visited).not.toContain(reporter.userId);
    expect(visited).not.toContain(outsider.userId);
    expect(visited).not.toContain(inactive.userId);

    // >50 mentions rejected on /mentionIds.
    const tooMany = Array.from({ length: 51 }, () => bystander.userId);
    const res51 = await reporter.api('POST', `/v1/work-items/${item.id}/comments`, {
      body: 'Too many',
      mentionIds: tooMany,
    });
    expect(res51.status).toBe(400);
  });

  test('null assignee works in groups, counts, calendar, checklist promotion, and captures', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const member = await env.addUser('member', 'Member');
    const guest = await env.addUser('guest', 'Guest');
    const proj = seedProject(env.store, env.orgId, {
      leadId: owner.userId,
      visibility: 'private',
      memberIds: [member.userId, guest.userId],
    });

    const open1 = await readJson<ItemDetail>(
      await member.api('POST', '/v1/work-items', {
        title: 'Open 1',
        typeKey: 'task',
        projectId: proj.id,
        assigneeId: null,
        dueOn: '2027-02-10',
      }),
      201,
    );
    await readJson<ItemDetail>(
      await member.api('POST', '/v1/work-items', {
        title: 'Open 2',
        typeKey: 'task',
        projectId: proj.id,
      }),
      201,
    );
    await readJson<ItemDetail>(
      await member.api('POST', '/v1/work-items', {
        title: 'Assigned',
        typeKey: 'task',
        projectId: proj.id,
        assigneeId: owner.userId,
      }),
      201,
    );

    // Guest can read unassigned item in private project where they are a member, but cannot edit or rank it (403).
    expect((await guest.api('GET', `/v1/work-items/${open1.id}`)).status).toBe(200);
    expect(
      (
        await guest.api('PATCH', `/v1/work-items/${open1.id}`, {
          expectedVersion: open1.version,
          changes: { title: 'Nope' },
        })
      ).status,
    ).toBe(403);

    // Checklist promote preserves null assignee.
    const entry = await readJson<{ id: string }>(
      await member.api('POST', `/v1/work-items/${open1.id}/checklist`, {
        expectedVersion: open1.version,
        text: 'Subtask',
      }),
      201,
    );
    const promoted = await readJson<ItemDetail>(
      await member.api('POST', `/v1/work-items/${open1.id}/checklist/${entry.id}/promote`, {}),
      201,
    );
    expect(promoted.assigneeId).toBeNull();

    // Base projection flat & grouped by assignee (null is its own group, paginates cleanly with limit=1).
    const flat = await readJson<{ data: Array<{ id: string; assigneeId: string | null }> }>(
      await member.api('GET', '/v1/base/sources/work/items?fields=id,assigneeId'),
      200,
    );
    expect(flat.data.find((r) => r.id === open1.id)?.assigneeId).toBeNull();

    const groups: Array<{ assigneeId: string | null; count: number }> = [];
    let cursor: string | null = null;
    let firstNullCursor: string | null = null;
    do {
      const q: string = `/v1/base/sources/work/items?groupBy=assignee&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page: { data: Array<{ assigneeId: string | null; count: number }>; nextCursor: string | null } =
        await readJson(await member.api('GET', q), 200);
      if (page.data.length === 1 && page.data[0]!.assigneeId === null) {
        firstNullCursor = page.nextCursor;
      }
      groups.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    expect(firstNullCursor).toBeTruthy();
    expect(groups).toEqual([
      { assigneeId: null, count: 3 },
      { assigneeId: owner.userId, count: 1 },
    ]);

    // Calendar markers include unassigned item.
    const markers = await readJson<{ data: Array<{ itemId: string }> }>(
      await member.api('GET', '/v1/work-calendar-markers?fromOn=2027-02-01&toOn=2027-02-28'),
      200,
    );
    expect(markers.data.some((m) => m.itemId === open1.id)).toBe(true);

    // Capture with null or omitted assigneeId creates unassigned item (not caller) and sends no notification.
    const doc = await readJson<{ id: string }>(
      await owner.api('POST', '/v1/workspace/assets', { kind: 'base', title: 'Capture source' }),
      201,
    );
    env.store.workspace.assets.get(doc.id)!.kind = 'doc';
    const source = { sourceModule: 'workspace', resourceType: 'document', resourceId: doc.id };
    env.store.notifications.reset();

    const capNull = await readJson<{ targetId: string }>(
      await owner.api('POST', '/v1/work-captures', {
        captureId: crypto.randomUUID(),
        source,
        targetKind: 'work_item',
        draft: { title: 'Captured null', typeKey: 'task', projectId: proj.id, assigneeId: null },
      }),
      201,
    );
    const capOmit = await readJson<{ targetId: string }>(
      await owner.api('POST', '/v1/work-captures', {
        captureId: crypto.randomUUID(),
        source,
        targetKind: 'work_item',
        draft: { title: 'Captured omitted', typeKey: 'task', projectId: proj.id },
      }),
      201,
    );
    expect((await readJson<ItemDetail>(await owner.api('GET', `/v1/work-items/${capNull.targetId}`), 200)).assigneeId).toBeNull();
    expect((await readJson<ItemDetail>(await owner.api('GET', `/v1/work-items/${capOmit.targetId}`), 200)).assigneeId).toBeNull();
    expect((await readJson<{ data: NotificationRow[] }>(await owner.api('GET', '/v1/notifications'), 200)).data).toHaveLength(0);

    // Capture with explicit assignee sends work_assigned notification.
    const capAssigned = await readJson<{ targetId: string }>(
      await owner.api('POST', '/v1/work-captures', {
        captureId: crypto.randomUUID(),
        source,
        targetKind: 'work_item',
        draft: { title: 'Captured assigned', typeKey: 'task', projectId: proj.id, assigneeId: member.userId },
      }),
      201,
    );
    const memberNotifs = await readJson<{ data: NotificationRow[] }>(
      await member.api('GET', '/v1/notifications'),
      200,
    );
    expect(memberNotifs.data.some((n) => n.kind === 'work_assigned' && n.target?.id === capAssigned.targetId)).toBe(true);

    // isUnassigned=true combined with assigneeId is 400.
    expect(
      (await member.api('GET', `/v1/work-items?isUnassigned=true&assigneeId=${owner.userId}`)).status,
    ).toBe(400);
  });

  test('equal ranks redistribute strictly, preserve version/updatedAt/history, and cursor-page across long/negative ranks', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const guest = await env.addUser('guest', 'Guest');
    const proj = seedProject(env.store, env.orgId, {
      leadId: owner.userId,
      visibility: 'private',
      memberIds: [guest.userId],
    });
    const state = ensureWorkState(env.store, env.orgId);

    const create = async (title: string) =>
      readJson<ItemDetail>(
        await owner.api('POST', '/v1/work-items', {
          title,
          typeKey: 'task',
          projectId: proj.id,
          assigneeId: null,
        }),
        201,
      );

    const items = [await create('A'), await create('B'), await create('C'), await create('D')];
    const [a, b, c, d] = items.sort((x, y) => (x.id < y.id ? -1 : 1)) as [
      ItemDetail,
      ItemDetail,
      ItemDetail,
      ItemDetail,
    ];
    // Force a, b, c to the exact same rank = "100", d to "200".
    state.ranks.set(a.id, '100');
    state.ranks.set(b.id, '100');
    state.ranks.set(c.id, '100');
    state.ranks.set(d.id, '200');

    const beforeHist = await readJson<{ data: unknown[] }>(
      await owner.api('GET', `/v1/work-items/${d.id}/history`),
      200,
    );

    // Move d before b: d must land strictly between a and b even though d.id > c.id.
    expect((await owner.api('POST', `/v1/work-items/${d.id}/rank`, { beforeId: b.id })).status).toBe(204);

    const listAll = async (sort: 'rank' | '-rank', limit = 2) => {
      const titles: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = `/v1/work-items?projectId=${proj.id}&sort=${sort}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const page: { data: ItemDetail[]; nextCursor: string | null } = await readJson(
          await owner.api('GET', q),
          200,
        );
        titles.push(...page.data.map((r) => r.title));
        cursor = page.nextCursor;
      } while (cursor);
      return titles;
    };

    expect(await listAll('rank')).toEqual([a.title, d.title, b.title, c.title]);
    expect(await listAll('-rank')).toEqual([c.title, b.title, d.title, a.title]);

    // Version, updatedAt, and history are untouched.
    const afterB = await readJson<ItemDetail>(await owner.api('GET', `/v1/work-items/${b.id}`), 200);
    expect(afterB.version).toBe(b.version);
    expect(afterB.updatedAt).toBe(b.updatedAt);
    const afterHist = await readJson<{ data: unknown[] }>(
      await owner.api('GET', `/v1/work-items/${d.id}/history`),
      200,
    );
    expect(afterHist.data).toHaveLength(beforeHist.data.length);

    // Guest who can read item (member of private project) but is not assigned gets 403.
    expect((await guest.api('POST', `/v1/work-items/${a.id}/rank`, { beforeId: b.id })).status).toBe(403);

    // Archived item gets 409.
    await readJson(
      await owner.api('PATCH', `/v1/work-items/${a.id}`, {
        expectedVersion: a.version,
        changes: { isArchived: true },
      }),
      200,
    );
    expect((await owner.api('POST', `/v1/work-items/${a.id}/rank`, { beforeId: b.id })).status).toBe(409);

    // Cursor paging across negative, equal, and 60-digit fractional ranks.
    const proj2 = seedProject(env.store, env.orgId, { leadId: owner.userId, visibility: 'company' });
    const expected: string[] = [];
    const makeIn = async (title: string, rank: string) => {
      const it = await readJson<ItemDetail>(
        await owner.api('POST', '/v1/work-items', {
          title,
          typeKey: 'task',
          projectId: proj2.id,
          assigneeId: null,
        }),
        201,
      );
      state.ranks.set(it.id, rank);
      return it;
    };
    for (let i = -2; i <= 2; i += 1) {
      const it = await makeIn(`N${i}`, String(i));
      expected.push(it.title);
    }
    const equalBatch: ItemDetail[] = [];
    for (let i = 0; i < 6; i += 1) equalBatch.push(await makeIn(`EQ${i}`, '42'));
    equalBatch.sort((x, y) => (x.id < y.id ? -1 : 1));
    expected.push(...equalBatch.map((x) => x.title));
    for (let i = 1; i <= 6; i += 1) {
      const it = await makeIn(`LONG${i}`, `100.${'0'.repeat(58)}0${i}`);
      expected.push(it.title);
    }

    const listProj2 = async (sort: 'rank' | '-rank') => {
      const out: string[] = [];
      let cursor: string | null = null;
      do {
        const q: string = `/v1/work-items?projectId=${proj2.id}&sort=${sort}&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const page: { data: ItemDetail[]; nextCursor: string | null } = await readJson(
          await owner.api('GET', q),
          200,
        );
        out.push(...page.data.map((r) => r.title));
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    };
    expect(await listProj2('rank')).toEqual(expected);
    expect(await listProj2('-rank')).toEqual([...expected].reverse());
  });

  test('work item images mark blobs in use, count once in org storage quota, and cap at 100', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const proj = seedProject(env.store, env.orgId, { leadId: owner.userId, visibility: 'company' });
    const item1 = await readJson<ItemDetail>(
      await owner.api('POST', '/v1/work-items', { title: 'Img 1', typeKey: 'task', projectId: proj.id }),
      201,
    );
    const item2 = await readJson<ItemDetail>(
      await owner.api('POST', '/v1/work-items', { title: 'Img 2', typeKey: 'task', projectId: proj.id }),
      201,
    );

    const blob1 = await uploadReadyPng(env.demoFetch, owner);
    const size1 = env.store.chat.blobs.get(blob1)!.sizeBytes;
    env.store.workspaceFiles.orgQuotaBytes.set(env.orgId, size1 + 10);

    expect((await owner.api('POST', `/v1/work-items/${item1.id}/images`, { blobId: blob1 })).status).toBe(201);
    // Blob is now in use: DELETE /v1/blobs/:id must conflict.
    expect((await owner.api('DELETE', `/v1/blobs/${blob1}`)).status).toBe(409);

    // Same blob on a second work item counts once in quota.
    expect((await owner.api('POST', `/v1/work-items/${item2.id}/images`, { blobId: blob1 })).status).toBe(201);
    const storage = await readJson<{ usedBytes: number }>(
      await owner.api('GET', '/v1/workspace/storage'),
      200,
    );
    expect(storage.usedBytes).toBe(size1);

    // A second distinct blob exceeding quota is refused with workspace_storage_limit_reached.
    const blob2 = await uploadReadyPng(env.demoFetch, owner, 400, 300);
    const overQuota = await owner.api('POST', `/v1/work-items/${item1.id}/images`, { blobId: blob2 });
    const overBody = await readJson<{ error: { code: string } }>(overQuota, 409);
    expect(overBody.error.code).toBe('workspace_storage_limit_reached');

    // Raise quota and test the 100-image cap; re-registering existing blob on a full item stays 200.
    env.store.workspaceFiles.orgQuotaBytes.set(env.orgId, 10_000_000);
    for (let i = 0; i < 99; i += 1) {
      const b = await uploadReadyPng(env.demoFetch, owner, 10 + i, 10);
      expect((await owner.api('POST', `/v1/work-items/${item1.id}/images`, { blobId: b })).status).toBe(201);
    }
    const blob101 = await uploadReadyPng(env.demoFetch, owner, 200, 200);
    expect((await owner.api('POST', `/v1/work-items/${item1.id}/images`, { blobId: blob101 })).status).toBe(409);
    expect((await owner.api('POST', `/v1/work-items/${item1.id}/images`, { blobId: blob1 })).status).toBe(200);
  });

  test('work notifications group comments and status transitions and exclude restricted rows from unreadCount', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const member = await env.addUser('member', 'Member');
    const watcher = await env.addUser('member', 'Watcher');
    const proj = seedProject(env.store, env.orgId, { leadId: owner.userId, visibility: 'company' });

    const item = await readJson<ItemDetail>(
      await owner.api('POST', '/v1/work-items', {
        title: 'Track me',
        typeKey: 'task',
        projectId: proj.id,
        assigneeId: member.userId,
      }),
      201,
    );
    await readJson(
      await owner.api('PUT', `/v1/work-items/${item.id}/watchers`, { userIds: [watcher.userId] }),
      200,
    );

    // Two comments group into one work_comment row for watcher with count=2 and newest preview.
    await readJson(
      await owner.api('POST', `/v1/work-items/${item.id}/comments`, { body: 'First note' }),
      201,
    );
    await readJson(
      await owner.api('POST', `/v1/work-items/${item.id}/comments`, { body: 'Second note' }),
      201,
    );
    const watcherNotifs = await readJson<{ data: NotificationRow[] }>(
      await watcher.api('GET', '/v1/notifications'),
      200,
    );
    const commentRow = watcherNotifs.data.find((n) => n.kind === 'work_comment')!;
    expect(commentRow.count).toBe(2);
    expect(commentRow.preview).toBe(`${item.key}: Second note`);

    // Two transitions group into one work_status row with count=2 and newest status label.
    const t1 = await readJson<ItemDetail>(
      await member.api('POST', `/v1/work-items/${item.id}/transition`, {
        expectedVersion: item.version,
        category: 'in_progress',
      }),
      200,
    );
    await readJson<ItemDetail>(
      await member.api('POST', `/v1/work-items/${item.id}/transition`, {
        expectedVersion: t1.version,
        category: 'in_review',
      }),
      200,
    );
    const ownerNotifs = await readJson<{ data: NotificationRow[] }>(
      await owner.api('GET', '/v1/notifications'),
      200,
    );
    const statusRow = ownerNotifs.data.find((n) => n.kind === 'work_status')!;
    expect(statusRow.count).toBe(2);
    expect(statusRow.preview).toBe(`${item.key} Track me: In review`);

    // Restricting project visibility drops member's unreadCount to 0.
    const beforeCount = await readJson<{ unreadCount: number }>(
      await member.api('GET', '/v1/notifications/unread-count'),
      200,
    );
    expect(beforeCount.unreadCount).toBeGreaterThan(0);
    await readJson(
      await owner.api('PATCH', `/v1/projects/${proj.id}`, {
        expectedVersion: proj.version,
        changes: { visibility: 'private' },
      }),
      200,
    );
    const afterCount = await readJson<{ unreadCount: number }>(
      await member.api('GET', '/v1/notifications/unread-count'),
      200,
    );
    expect(afterCount.unreadCount).toBe(0);
  });

  test('team-detached triage items exclude leads of other teams from GET, mentions, and unrestricted notifications', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const leadA = await env.addUser('member', 'Lead Alpha');
    const leadB = await env.addUser('member', 'Lead Beta');
    const teamA = await readJson<{ id: string }>(
      await owner.api('POST', '/v1/teams', { name: 'Alpha', handle: 'alpha', leadId: leadA.userId }),
      201,
    );
    await readJson<{ id: string }>(
      await owner.api('POST', '/v1/teams', { name: 'Beta', handle: 'beta', leadId: leadB.userId }),
      201,
    );
    const state = ensureWorkState(env.store, env.orgId);
    const triageItem = state.createItem('Detached triage', null, owner.userId, null, teamA.id, {
      category: 'triage',
    });

    // Delete Team Alpha: item is detached (`teamId = null`, marked in `teamDetachedItems`).
    expect((await owner.api('DELETE', `/v1/teams/${teamA.id}`)).status).toBe(204);
    expect(state.teamDetachedItems.has(triageItem.id)).toBe(true);

    // Lead Beta (lead of another team) gets 404 on GET, is NOT offered in mention-candidates,
    // and cannot be mentioned on the detached triage item.
    expect((await leadB.api('GET', `/v1/work-items/${triageItem.id}`)).status).toBe(404);
    const cands = await readJson<{ data: Array<{ id: string }> }>(
      await owner.api('GET', `/v1/work-items/${triageItem.id}/mention-candidates`),
      200,
    );
    expect(cands.data.some((c) => c.id === leadB.userId)).toBe(false);
    expect(
      (
        await owner.api('POST', `/v1/work-items/${triageItem.id}/comments`, {
          body: 'Ping',
          mentionIds: [leadB.userId],
        })
      ).status,
    ).toBe(400);
    const betaNotifs = await readJson<{ data: NotificationRow[] }>(
      await leadB.api('GET', '/v1/notifications'),
      200,
    );
    expect(betaNotifs.data).toHaveLength(0);
  });

  test('image registration checks blob existence, owner, size, and type before the 100 image limit', async () => {
    const env = await createEnv();
    const owner = await env.addUser('owner', 'Owner');
    const other = await env.addUser('member', 'Other');
    const proj = seedProject(env.store, env.orgId, { leadId: owner.userId, visibility: 'company' });
    const item = await readJson<ItemDetail>(
      await owner.api('POST', '/v1/work-items', {
        title: 'Full gallery',
        typeKey: 'task',
        projectId: proj.id,
        assigneeId: owner.userId,
      }),
      201,
    );

    // Fill the item to the 100 image limit.
    const state = ensureWorkState(env.store, env.orgId);
    for (let i = 0; i < 100; i += 1) {
      state.addImage(item.id, crypto.randomUUID(), { width: 10, height: 10 });
    }

    // 1. Nonexistent blob -> 404 (not 409).
    expect(
      (await owner.api('POST', `/v1/work-items/${item.id}/images`, { blobId: crypto.randomUUID() })).status,
    ).toBe(404);

    // 2. Another user's blob -> 404 (not 409).
    const otherBlobId = await uploadReadyPng(env.demoFetch, other);
    expect(
      (await owner.api('POST', `/v1/work-items/${item.id}/images`, { blobId: otherBlobId })).status,
    ).toBe(404);

    // 3. Non-image MIME type -> 400 (not 409).
    const txtBytes = new TextEncoder().encode('hello');
    const txtSha = await computeSha256Hex(txtBytes);
    const txtInit = await readJson<{ blob: { id: string }; upload: { url: string; headers: Array<{ name: string; value: string }> } }>(
      await owner.api('POST', '/v1/blobs', {
        filename: 'note.txt',
        contentType: 'text/plain',
        sizeBytes: txtBytes.byteLength,
        sha256: txtSha,
      }),
      201,
    );
    const txtHeaders: Record<string, string> = {};
    for (const h of txtInit.upload.headers) txtHeaders[h.name] = h.value;
    await env.demoFetch(txtInit.upload.url, { method: 'PUT', headers: txtHeaders, body: txtBytes });
    await owner.api('POST', `/v1/blobs/${txtInit.blob.id}/complete`, {});
    expect(
      (await owner.api('POST', `/v1/work-items/${item.id}/images`, { blobId: txtInit.blob.id })).status,
    ).toBe(400);

    // 4. Oversized blob -> 413 (not 409).
    const validBlobId = await uploadReadyPng(env.demoFetch, owner);
    const bigBlobId = await uploadReadyPng(env.demoFetch, owner);
    env.store.chat.blobs.get(bigBlobId)!.sizeBytes = 60 * 1024 * 1024;
    expect(
      (await owner.api('POST', `/v1/work-items/${item.id}/images`, { blobId: bigBlobId })).status,
    ).toBe(413);

    // 5. Valid new image now hits the 100 image limit -> 409 conflict.
    expect(
      (await owner.api('POST', `/v1/work-items/${item.id}/images`, { blobId: validBlobId })).status,
    ).toBe(409);
  });
});
