import { describe, expect, test } from 'bun:test';
import { DemoStore } from '../../../store';
import {
  bodyJson,
  ensureWorkState,
  errorCode,
  itemBody,
  seedProduct,
  seedProject,
  seedRelease,
  seedSprint,
  setupOrg,
} from './harness';

type Detail = {
  id: string;
  key: string;
  version: number;
  projectId: string | null;
  parentId: string | null;
  category: string;
  priority: string;
  title: string;
  isBlocked: boolean;
  hasRestrictedBlockers: boolean;
  productIds: string[];
  blockedByIds: string[];
  productContributions: Array<{ productId: string; reasons: string[] }>;
  checklist: Array<{ id: string; text: string; isDone: boolean; promotedItemId: string | null }>;
};

describe('work items demo transport', () => {
  test('create is replay safe, conflict safe, and replay rechecks current ACL', async () => {
    const store = new DemoStore();
    const { orgId, owner, member, fetch, fixtures } = await setupOrg(store);
    const project = seedProject(store, orgId, { leadId: owner.userId, visibility: 'private' });

    const input = itemBody(owner.userId, { projectId: project.id });
    const created = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', input, { key: 'create-1' }),
      201,
    );
    expect(created).toMatchObject({ version: 1, projectId: project.id, category: 'todo' });
    expect(created.key).toMatch(/^PRJ1-\d+$/);

    const replay = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', input, { key: 'create-1' }),
      201,
    );
    expect(replay).toEqual(created);

    await errorCode(await owner.api('POST', '/v1/work-items', { ...input, title: 'Other' }, { key: 'create-1' }), 409, 'conflict');
    await errorCode(await owner.api('POST', '/v1/work-items', input, { key: null }), 400, 'invalid_request');

    // Revoking the creator's project membership invalidates the cached replay.
    ensureWorkState(store, orgId).projects.get(project.id)!.leadId = member.userId;
    await errorCode(await owner.api('POST', '/v1/work-items', input, { key: 'create-1' }), 404, 'not_found');

    // Cross-org lookup is the same 404 as a missing row.
    const outsider = await fixtures.createUser({ role: 'owner' });
    const token = `session-${outsider.userId}`;
    store.createSession(token, outsider.userId, outsider.orgId);
    const otherFetchResult = await fetch(`/v1/work-items/${created.id}`, {
      method: 'GET',
      headers: { cookie: `achilles_session=${token}` },
    });
    await errorCode(otherFetchResult, 404, 'not_found');
  });

  test('three levels, unified wait graph cycles, blockers, and Epic derivation', async () => {
    const store = new DemoStore();
    const { owner } = await setupOrg(store);
    const base = itemBody(owner.userId);
    const create = async (extra: Record<string, unknown>) =>
      bodyJson<Detail>(await owner.api('POST', '/v1/work-items', { ...base, ...extra }), 201);

    const epic = await create({ typeKey: 'epic', title: 'Epic root' });
    const childA = await create({ parentId: epic.id, title: 'Task A' });
    const childB = await create({ parentId: epic.id, title: 'Task B' });
    const grandchild = await create({ parentId: childA.id, title: 'Task A.1' });
    await errorCode(await owner.api('POST', '/v1/work-items', { ...base, parentId: grandchild.id }), 409, 'conflict');

    await errorCode(await owner.api('POST', `/v1/work-items/${epic.id}/transition`, { expectedVersion: 1, category: 'done' }), 409, 'conflict');
    await errorCode(await owner.api('POST', '/v1/work-items', { ...base, typeKey: 'epic', parentId: childA.id }), 409, 'conflict');

    const links = (item: Detail, blockedByIds: string[], relatedIds: string[] = [], duplicateOfId: string | null = null) =>
      owner.api('PUT', `/v1/work-items/${item.id}/links`, {
        expectedVersion: item.version,
        productIds: [],
        featureIds: [],
        blockedByIds,
        relatedIds,
        duplicateOfId,
      });

    await errorCode(await links(childA, [epic.id]), 409, 'conflict');
    const blockedA = await bodyJson<Detail>(await links(childA, [childB.id]), 200);
    expect(blockedA.isBlocked).toBe(true);
    await errorCode(await owner.api('POST', `/v1/work-items/${childA.id}/transition`, { expectedVersion: 2, category: 'done' }), 409, 'conflict');
    await errorCode(
      await owner.api('POST', `/v1/work-items/${childA.id}/reparent`, { expectedVersion: 2, parentId: childB.id }),
      409,
      'conflict',
    );

    await bodyJson(await owner.api('POST', `/v1/work-items/${childB.id}/transition`, { expectedVersion: 1, category: 'done' }), 200);
    expect((await bodyJson<Detail>(await owner.api('GET', `/v1/work-items/${epic.id}`), 200)).category).toBe('in_progress');
    await errorCode(await owner.api('POST', `/v1/work-items/${childA.id}/transition`, { expectedVersion: 2, category: 'done' }), 409, 'conflict');
    await bodyJson(await owner.api('POST', `/v1/work-items/${grandchild.id}/transition`, { expectedVersion: 1, category: 'done' }), 200);
    await bodyJson(await owner.api('POST', `/v1/work-items/${childA.id}/transition`, { expectedVersion: 2, category: 'done' }), 200);
    expect((await bodyJson<Detail>(await owner.api('GET', `/v1/work-items/${epic.id}`), 200)).category).toBe('done');

    const x = await create({ title: 'X' });
    const y = await create({ title: 'Y' });
    const z = await create({ title: 'Z' });
    await bodyJson(await links(y, [], [x.id], x.id), 200);
    await errorCode(await links(z, [], [], y.id), 409, 'conflict');
  });

  test('move preserves the key, clears sprint and project selection scope, and denies planned releases', async () => {
    const store = new DemoStore();
    const { orgId, owner } = await setupOrg(store);
    const state = ensureWorkState(store, orgId);
    const project = seedProject(store, orgId, { leadId: owner.userId, visibility: 'private' });
    const product = seedProduct(store, orgId, owner.userId);
    const planned = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { projectId: project.id, productIds: [product.id] })),
      201,
    );
    const movable = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { projectId: project.id })),
      201,
    );
    const sprint = seedSprint(store, orgId, project.id, [planned.id, movable.id]);
    seedRelease(store, orgId, product.id, owner.userId, [planned.id], 'planned');
    state.projectLinks.set(project.id, [
      { productId: product.id, mode: 'selected', itemIds: [planned.id, movable.id] },
    ]);

    await errorCode(
      await owner.api('POST', `/v1/work-items/${planned.id}/move`, { expectedVersion: 1, projectId: null, teamId: null }),
      409,
      'conflict',
    );
    const moved = await bodyJson<Detail>(
      await owner.api('POST', `/v1/work-items/${movable.id}/move`, { expectedVersion: 1, projectId: null, teamId: null }),
      200,
    );
    expect(moved).toMatchObject({ id: movable.id, key: movable.key, projectId: null, version: 2 });
    expect(state.sprints.get(sprint.id)!.itemIds).toEqual([planned.id]);
    expect(state.projectLinks.get(project.id)![0]!.itemIds).toEqual([planned.id]);
  });

  test('links replace atomically, guard hidden links, and compute deduplicated contributions', async () => {
    const store = new DemoStore();
    const { orgId, owner, member } = await setupOrg(store);
    const state = ensureWorkState(store, orgId);
    const project = seedProject(store, orgId, {
      leadId: owner.userId,
      visibility: 'company',
      key: 'Q4L',
    });
    const prodA = seedProduct(store, orgId, owner.userId, { name: 'A' });
    const prodB = seedProduct(store, orgId, owner.userId, { name: 'B' });
    const privateProd = seedProduct(store, orgId, owner.userId, { name: 'Private', visibility: 'private' });
    state.projectLinks.set(project.id, [
      { productId: prodA.id, mode: 'all', itemIds: [] },
      { productId: prodB.id, mode: 'selected', itemIds: [] },
    ]);
    const item = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(member.userId, { projectId: project.id })),
      201,
    );
    state.projectLinks.get(project.id)![1]!.itemIds.push(item.id);

    const linked = await bodyJson<Detail>(
      await owner.api('PUT', `/v1/work-items/${item.id}/links`, {
        expectedVersion: 1,
        productIds: [prodA.id],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: null,
      }),
      200,
    );
    expect(linked).toMatchObject({ version: 2, productIds: [prodA.id] });
    expect(linked.productContributions).toEqual(
      expect.arrayContaining([
        { productId: prodA.id, reasons: ['direct', 'project'] },
        { productId: prodB.id, reasons: ['project'] },
      ]),
    );
    await errorCode(
      await owner.api('PUT', `/v1/work-items/${item.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: null,
      }),
      409,
      'conflict',
    );

    const privateItem = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(member.userId, {
        projectId: project.id,
        productIds: [privateProd.id],
      })),
      201,
    );
    const memberView = await bodyJson<Detail>(await member.api('GET', `/v1/work-items/${privateItem.id}`), 200);
    expect(memberView.productIds).toEqual([]);
    expect(memberView.productContributions.some((entry) => entry.productId === privateProd.id)).toBe(false);
    const ownerView = await bodyJson<Detail>(await owner.api('GET', `/v1/work-items/${privateItem.id}`), 200);
    expect(ownerView.productIds).toEqual([privateProd.id]);

    // Replacing links must not silently drop a link hidden from the caller.
    await errorCode(
      await member.api('PUT', `/v1/work-items/${privateItem.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: null,
      }),
      409,
      'conflict',
    );

    // Hidden blockers stay counted but are redacted from relationship IDs.
    const privateProject = seedProject(store, orgId, { leadId: owner.userId, visibility: 'private' });
    const hiddenBlocker = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { projectId: privateProject.id })),
      201,
    );
    const blocked = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(member.userId, {
        projectId: project.id,
      })),
      201,
    );
    await bodyJson(
      await owner.api('PUT', `/v1/work-items/${blocked.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [hiddenBlocker.id],
        relatedIds: [],
        duplicateOfId: null,
      }),
      200,
    );
    const memberBlocked = await bodyJson<Detail>(await member.api('GET', `/v1/work-items/${blocked.id}`), 200);
    expect(memberBlocked).toMatchObject({ isBlocked: true, hasRestrictedBlockers: true, blockedByIds: [] });
  });

  test('bulk edit validates every target before writing anything and replays idempotently', async () => {
    const store = new DemoStore();
    const { member, guest } = await setupOrg(store);
    const create = async (title: string) =>
      bodyJson<Detail>(await member.api('POST', '/v1/work-items', itemBody(member.userId, { title })), 201);
    const a = await create('Item 1');
    const b = await create('Item 2');

    await errorCode(
      await member.api('POST', '/v1/work-items/bulk-edit', {
        targets: [
          { id: a.id, expectedVersion: 1 },
          { id: b.id, expectedVersion: 99 },
        ],
        changes: { priority: 'urgent' },
      }),
      409,
      'conflict',
    );
    expect((await bodyJson<Detail>(await member.api('GET', `/v1/work-items/${a.id}`), 200)).priority).toBe('medium');

    const request = {
      targets: [
        { id: a.id, expectedVersion: 1 },
        { id: b.id, expectedVersion: 1 },
      ],
      changes: { priority: 'urgent', labels: ['launch'] },
    };
    const bulk = await bodyJson<{ items: Array<{ id: string; priority: string; version: number }> }>(
      await member.api('POST', '/v1/work-items/bulk-edit', request, { key: 'bulk-1' }),
      200,
    );
    expect(bulk.items).toHaveLength(2);
    expect(bulk.items.every((row) => row.priority === 'urgent' && row.version === 2)).toBe(true);
    const replay = await bodyJson<typeof bulk>(
      await member.api('POST', '/v1/work-items/bulk-edit', request, { key: 'bulk-1' }),
      200,
    );
    expect(replay).toEqual(bulk);
    await errorCode(
      await member.api('POST', '/v1/work-items/bulk-edit', { ...request, changes: { priority: 'low' } }, { key: 'bulk-1' }),
      409,
      'conflict',
    );
    await errorCode(
      await guest.api('POST', '/v1/work-items/bulk-edit', {
        targets: [{ id: a.id, expectedVersion: 2 }],
        changes: { priority: 'low' },
      }),
      403,
      'permission_denied',
    );
  });

  test('checklist CRUD, promotion defaults, idempotency, and depth guard', async () => {
    const store = new DemoStore();
    const { orgId, owner } = await setupOrg(store);
    const product = seedProduct(store, orgId, owner.userId);
    const parent = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, {
        dueOn: '2026-12-20',
        productIds: [product.id],
        checklist: ['Draft release notes', 'Already done step'],
      })),
      201,
    );
    expect(parent.checklist).toHaveLength(2);
    const [openEntry, doneEntry] = parent.checklist;

    await bodyJson(
      await owner.api('PATCH', `/v1/work-items/${parent.id}/checklist/${doneEntry!.id}`, {
        expectedVersion: 1,
        isDone: true,
      }),
      200,
    );
    await errorCode(
      await owner.api('POST', `/v1/work-items/${parent.id}/checklist/${doneEntry!.id}/promote`, {}),
      409,
      'conflict',
    );

    const promoted = await bodyJson<Detail>(
      await owner.api('POST', `/v1/work-items/${parent.id}/checklist/${openEntry!.id}/promote`, { expectedVersion: 2 }),
      201,
    );
    expect(promoted).toMatchObject({
      title: 'Draft release notes',
      typeKey: 'task',
      parentId: parent.id,
      projectId: null,
    });
    expect(promoted.key).toMatch(/^WRK-\d+$/);
    expect(promoted.key).not.toBe(parent.key);

    const retry = await bodyJson<Detail>(
      await owner.api('POST', `/v1/work-items/${parent.id}/checklist/${openEntry!.id}/promote`, {}),
      200,
    );
    expect(retry.id).toBe(promoted.id);

    const leaf = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, {
        parentId: promoted.id,
        checklist: ['Too deep'],
      })),
      201,
    );
    await errorCode(
      await owner.api('POST', `/v1/work-items/${leaf.id}/checklist/${leaf.checklist[0]!.id}/promote`, {}),
      409,
      'conflict',
    );

    const added = await bodyJson<{ id: string }>(
      await owner.api('POST', `/v1/work-items/${parent.id}/checklist`, { expectedVersion: 3, text: 'New step' }, { key: 'chk-1' }),
      201,
    );
    const addedReplay = await bodyJson<{ id: string }>(
      await owner.api('POST', `/v1/work-items/${parent.id}/checklist`, { expectedVersion: 3, text: 'New step' }, { key: 'chk-1' }),
      201,
    );
    expect(addedReplay.id).toBe(added.id);
    await owner.api('PATCH', `/v1/work-items/${parent.id}/checklist/${added.id}`, { expectedVersion: 4, text: 'Renamed' });
    const afterDelete = await owner.api('DELETE', `/v1/work-items/${parent.id}/checklist/${added.id}?expectedVersion=5`);
    expect(afterDelete.status).toBe(204);
  });

  test('comments, watchers, history, and saved views enforce ACL and versions', async () => {
    const store = new DemoStore();
    const { orgId, owner, member } = await setupOrg(store);
    const privProj = seedProject(store, orgId, { leadId: owner.userId, visibility: 'private' });
    const item = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { projectId: privProj.id })),
      201,
    );

    const c1 = await bodyJson<{ id: string; body: string }>(
      await owner.api('POST', `/v1/work-items/${item.id}/comments`, { body: 'First note', replyToId: null, attachmentIds: [] }),
      201,
    );
    const c2 = await bodyJson<{ id: string; replyToId: string | null }>(
      await owner.api('POST', `/v1/work-items/${item.id}/comments`, { body: 'Threaded reply', replyToId: c1.id, attachmentIds: [] }),
      201,
    );
    expect(c2.replyToId).toBe(c1.id);
    const comments = await bodyJson<{ data: Array<{ id: string }> }>(
      await owner.api('GET', `/v1/work-items/${item.id}/comments`),
      200,
    );
    expect(comments.data.map((c) => c.id)).toEqual([c1.id, c2.id]);

    await errorCode(
      await owner.api('PUT', `/v1/work-items/${item.id}/watchers`, { userIds: [member.userId] }),
      409,
      'conflict',
    );
    const watchers = await bodyJson<{ userIds: string[] }>(
      await owner.api('PUT', `/v1/work-items/${item.id}/watchers`, { userIds: [owner.userId] }),
      200,
    );
    expect(watchers.userIds).toEqual([owner.userId]);

    const history = await bodyJson<{ data: Array<{ event: string }> }>(
      await owner.api('GET', `/v1/work-items/${item.id}/history`),
      200,
    );
    expect(history.data.map((h) => h.event)).toEqual(['created', 'commented', 'commented']);

    await errorCode(
      await owner.api('POST', '/v1/work-views', {
        name: 'Bad focus view',
        filters: { focusKind: 'project', focusId: privProj.id },
        sort: 'dueOn',
        layout: 'board',
        groupBy: 'team',
        columns: ['key', 'title'],
      }),
      400,
      'invalid_request',
    );
    const view = await bodyJson<{ id: string; version: number; layout: string }>(
      await owner.api('POST', '/v1/work-views', {
        name: 'No project board',
        filters: { isUnassignedToProject: true },
        sort: 'dueOn',
        layout: 'board',
        groupBy: 'team',
        columns: ['key', 'title', 'dueOn'],
      }),
      201,
    );
    expect(view).toMatchObject({ version: 1, layout: 'board' });
    await errorCode(await member.api('GET', `/v1/work-views/${view.id}`), 404, 'not_found');
    await errorCode(
      await owner.api('PATCH', `/v1/work-views/${view.id}`, { expectedVersion: 9, layout: 'timeline' }),
      409,
      'conflict',
    );
    const updatedView = await bodyJson<{ version: number; layout: string }>(
      await owner.api('PATCH', `/v1/work-views/${view.id}`, { expectedVersion: 1, layout: 'timeline' }),
      200,
    );
    expect(updatedView).toMatchObject({ version: 2, layout: 'timeline' });
    expect((await owner.api('DELETE', `/v1/work-views/${view.id}?expectedVersion=2`)).status).toBe(204);
  });

  test('filters, archive, private ACL, guest limits, and cursor binding', async () => {
    const store = new DemoStore();
    const { orgId, owner, admin, member, guest } = await setupOrg(store);

    await errorCode(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { dueOn: '2026-02-30' })),
      400,
      'invalid_request',
    );
    await errorCode(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { startOn: '2026-12-20', dueOn: '2026-12-10' })),
      400,
      'invalid_request',
    );

    const privProj = seedProject(store, orgId, { leadId: owner.userId, visibility: 'private' });
    const privItem = await bodyJson<Detail>(
      await owner.api('POST', '/v1/work-items', itemBody(owner.userId, { projectId: privProj.id, title: 'Private work', dueOn: '2026-12-05' })),
      201,
    );
    await errorCode(await admin.api('GET', `/v1/work-items/${privItem.id}`), 404, 'not_found');
    await errorCode(
      await admin.api('GET', `/v1/work-items?focusKind=project&focusId=${privProj.id}`),
      404,
      'not_found',
    );
    await errorCode(await owner.api('GET', '/v1/work-items?focusKind=project'), 400, 'invalid_request');
    await errorCode(
      await owner.api('GET', `/v1/work-items?projectId=${privProj.id}&isUnassignedToProject=true`),
      400,
      'invalid_request',
    );

    const createMember = async (title: string, dueOn: string | null) =>
      bodyJson<Detail>(
        await member.api('POST', '/v1/work-items', itemBody(member.userId, { title, dueOn })),
        201,
      );
    const a = await createMember('Due early', '2026-12-01');
    const b = await createMember('Due later', '2026-12-15');
    const c = await createMember('No due', null);

    const p1 = await bodyJson<{ data: Array<{ id: string }>; nextCursor: string | null }>(
      await member.api('GET', '/v1/work-items?isUnassignedToProject=true&sort=dueOn&limit=2'),
      200,
    );
    expect(p1.data.map((row) => row.id)).toEqual([a.id, b.id]);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await bodyJson<{ data: Array<{ id: string }>; nextCursor: string | null }>(
      await member.api('GET', `/v1/work-items?isUnassignedToProject=true&sort=dueOn&limit=2&cursor=${p1.nextCursor}`),
      200,
    );
    expect(p2.data.map((row) => row.id)).toEqual([c.id]);
    expect(p2.nextCursor).toBeNull();
    await errorCode(
      await member.api('GET', `/v1/work-items?sort=-dueOn&limit=2&cursor=${p1.nextCursor}`),
      400,
      'invalid_request',
    );
    await errorCode(
      await owner.api('GET', `/v1/work-items?isUnassignedToProject=true&sort=dueOn&limit=2&cursor=${p1.nextCursor}`),
      400,
      'invalid_request',
    );

    await bodyJson(await member.api('PATCH', `/v1/work-items/${c.id}`, {
      expectedVersion: 1,
      changes: { isArchived: true },
    }), 200);
    await errorCode(
      await member.api('PATCH', `/v1/work-items/${c.id}`, {
        expectedVersion: 2,
        changes: { title: 'Edited archived' },
      }),
      409,
      'conflict',
    );
    const onlyArchived = await bodyJson<{ data: Array<{ id: string }> }>(
      await member.api('GET', '/v1/work-items?archive=only'),
      200,
    );
    expect(onlyArchived.data.map((row) => row.id)).toEqual([c.id]);

    await errorCode(await guest.api('POST', '/v1/work-items', itemBody(guest.userId)), 403, 'permission_denied');
    const guestItem = await bodyJson<Detail>(
      await member.api('POST', '/v1/work-items', itemBody(guest.userId)),
      201,
    );
    const guestEdited = await bodyJson<Detail>(
      await guest.api('PATCH', `/v1/work-items/${guestItem.id}`, {
        expectedVersion: 1,
        changes: { title: 'Guest update' },
      }),
      200,
    );
    expect(guestEdited.title).toBe('Guest update');

    // Moving or creating is not a guest path.
    await errorCode(
      await guest.api('POST', `/v1/work-items/${guestItem.id}/move`, {
        expectedVersion: 2,
        projectId: null,
        teamId: null,
      }),
      403,
      'permission_denied',
    );
  });
});
