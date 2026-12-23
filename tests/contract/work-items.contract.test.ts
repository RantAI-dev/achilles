import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person } from './org-fixtures.ts';
import { workApi, newItem, newProduct, newProject } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

type ItemDetail = {
  id: string;
  key: string;
  title: string;
  typeKey: string;
  category: string;
  priority: string;
  projectId: string | null;
  teamId: string | null;
  parentId: string | null;
  assigneeId: string;
  startOn: string | null;
  dueOn: string | null;
  publishOn: string | null;
  isArchived: boolean;
  isBlocked: boolean;
  hasRestrictedBlockers: boolean;
  productIds: string[];
  featureIds: string[];
  blockedByIds: string[];
  blockingIds: string[];
  relatedIds: string[];
  duplicateOfId: string | null;
  childIds: string[];
  productContributions: Array<{ productId: string; reasons: string[] }>;
  version: number;
};

type ItemPage = { data: Array<{ id: string; key: string; dueOn: string | null; isArchived: boolean; isBlocked: boolean }>; nextCursor: string | null };

describeContract('tasks', (target) => {
  test('T02 enforces adjacent advances and a reason for reopening into review', async () => {
    const actor = await person(target(), 'owner');
    const api = workApi(target(), actor);
    const item = await json<ItemDetail>(await api('POST', '/work-items', {
      ...newItem(actor.userId), typeKey: 'story', acceptance: 'Approved brief',
    }), 201);
    const move = (expectedVersion: number, category: string, reason?: string) =>
      api('POST', `/work-items/${item.id}/transition`, { expectedVersion, category, reason });
    await expectErrorEnvelope(await move(1, 'in_review'), 'conflict');
    await expectErrorEnvelope(await move(1, 'done'), 'conflict');
    await json(await move(1, 'in_progress'), 200);
    await json(await move(2, 'in_review'), 200);
    await json(await move(3, 'in_progress'), 200);
    await json(await move(4, 'in_review'), 200);
    await json(await move(5, 'done'), 200);
    await expectErrorEnvelope(await move(6, 'in_review', '  '), 'invalid_request');
    await expectErrorEnvelope(await move(6, 'todo', 'Changed brief'), 'conflict');
    expect(await json<ItemDetail>(await move(6, 'in_review', 'Changed brief'), 200))
      .toMatchObject({ category: 'in_review', version: 7 });
  });

  test('a receipt for a visible item does not disclose a revoked private product', async () => {
    const { owner, member } = await orgWithRoles(target());
    const admin = workApi(target(), owner);
    const api = workApi(target(), member);
    const product = await json<{ id: string; version: number }>(await admin('POST', '/products', {
      ...newProduct(owner.userId), visibility: 'private', memberIds: [member.userId],
    }), 201);
    const body = { ...newItem(member.userId), productIds: [product.id] };
    const key = Bun.randomUUIDv7();
    const item = await json<ItemDetail>(await api('POST', '/work-items', body, key), 201);
    expect(item.productIds).toEqual([product.id]);
    await json(await admin('PATCH', '/products/' + product.id, {
      expectedVersion: product.version, changes: { memberIds: [] },
    }), 200);
    const current = await json<ItemDetail>(await api('GET', '/work-items/' + item.id), 200);
    expect(current.productIds).toEqual([]);
    const replay = await json<ItemDetail>(await api('POST', '/work-items', body, key), 201);
    expect(replay.id).toBe(item.id);
    expect(replay.productIds).toEqual([]);
    expect(replay.productContributions).toEqual([]);
  });

  test('an open child blocks the parent consistently in list, detail and transitions', async () => {
    const actor = await person(target(), 'owner');
    const api = workApi(target(), actor);
    const base = newItem(actor.userId);
    const parent = await json<ItemDetail>(await api('POST', '/work-items', base), 201);
    const child = await json<ItemDetail>(await api('POST', '/work-items', { ...base, parentId: parent.id }), 201);
    const path = `/work-items/${parent.id}`;
    const current = await json<ItemDetail>(await api('GET', path), 200);
    expect(current.isBlocked).toBe(true);
    const blocked = await json<ItemPage>(await api('GET', '/work-items?isBlocked=true'), 200);
    expect(blocked.data.map(row => row.id)).toEqual([parent.id]);
    await expectErrorEnvelope(await api('POST', path + '/transition', {
      expectedVersion: current.version, category: 'done',
    }), 'conflict');
    await json(await api('POST', `/work-items/${child.id}/transition`, {
      expectedVersion: child.version, category: 'done',
    }), 200);
    const ready = await json<ItemDetail>(await api('GET', path), 200);
    expect(ready.isBlocked).toBe(false);
    await json(await api('POST', path + '/transition', { expectedVersion: ready.version, category: 'done' }), 200);
  });

  test('approval items cannot be decided via an ordinary work transition', async () => {
    const actor = await person(target(), 'owner');
    const api = workApi(target(), actor);
    const item = await json<ItemDetail & { capabilities: { canTransition: boolean } }>(
      await api('POST', '/work-items', { ...newItem(actor.userId), typeKey: 'approval' }), 201,
    );
    for (const category of ['done', 'declined', 'in_progress']) {
      await expectErrorEnvelope(await api('POST', `/work-items/${item.id}/transition`, {
        expectedVersion: item.version, category, reason: 'Attempted manual decision',
      }), 'conflict');
    }
    expect(item.capabilities.canTransition).toBe(false);
    expect(await json(await api('GET', `/work-items/${item.id}`), 200)).toMatchObject({
      category: 'todo', version: item.version,
    });
  });

  test('C04 lifecycle: explicit null project, immutable key on move, deduplicated product attribution, and transition', async () => {
    const actor = await person(target(), 'owner');
    const otherOrg = await person(target(), 'owner');
    const api = workApi(target(), actor);

    const prodA = await json<{ id: string }>(await api('POST', '/products', newProduct(actor.userId)), 201);
    const prodB = await json<{ id: string }>(await api('POST', '/products', { ...newProduct(actor.userId), name: 'TokenHub' }), 201);
    const proj = await json<{ id: string; version: number }>(await api('POST', '/projects', newProject(actor.userId)), 201);

    // Step 01: create outside every project with explicit projectId: null.
    const created = await json<ItemDetail>(await api('POST', '/work-items', newItem(actor.userId)), 201);
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({ version: 1, projectId: null, category: 'todo' });
    expect(created.key).toMatch(/^WRK-\d+$/);

    // Step 02: move into project keeps key immutable.
    const moved = await json<ItemDetail>(
      await api('POST', `/work-items/${created.id}/move`, { expectedVersion: 1, projectId: proj.id, teamId: null }),
      200,
    );
    expect(moved).toMatchObject({ id: created.id, key: created.key, version: 2, projectId: proj.id });

    // Step 03: project contributes to prodA (all) and prodB (selected).
    await json(
      await api('PUT', `/projects/${proj.id}/product-links`, {
        expectedVersion: 1,
        links: [
          { productId: prodA.id, mode: 'all', itemIds: [] },
          { productId: prodB.id, mode: 'selected', itemIds: [created.id] },
        ],
      }),
      200,
    );

    // Step 04: add direct product link to prodA too.
    const linked = await json<ItemDetail>(
      await api('PUT', `/work-items/${created.id}/links`, {
        expectedVersion: 2,
        productIds: [prodA.id],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: null,
      }),
      200,
    );
    expect(linked).toMatchObject({ id: created.id, version: 3, productIds: [prodA.id] });
    expect(linked.productContributions).toEqual(
      expect.arrayContaining([
        { productId: prodA.id, reasons: ['direct', 'project'] },
        { productId: prodB.id, reasons: ['project'] },
      ]),
    );

    // Step 05: stale replacement rejected with no writes.
    await expectErrorEnvelope(
      await api('PUT', `/work-items/${created.id}/links`, {
        expectedVersion: 2,
        productIds: [],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: null,
      }),
      'conflict',
    );

    // Step 06: transition unblocked task to done.
    const done = await json<ItemDetail>(
      await api('POST', `/work-items/${created.id}/transition`, {
        expectedVersion: 3,
        category: 'done',
        reason: 'Copy approved',
      }),
      200,
    );
    expect(done).toMatchObject({ id: created.id, version: 4, category: 'done' });

    // Step 11: multiple attribution paths still yield one deduplicated row.
    const list = await json<ItemPage>(
      await api('GET', `/work-items?productId=${prodA.id}&sort=dueOn&limit=50`),
      200,
    );
    expectCamelCaseKeys(list);
    expect(list.data.map((r) => r.id)).toEqual([created.id]);
    expect(list.nextCursor).toBeNull();

    // Step 12: cross-org lookup returns 404.
    await expectErrorEnvelope(
      await workApi(target(), otherOrg)('GET', `/work-items/${created.id}`),
      'not_found',
    );
  });

  test('unified wait-graph prevents hierarchy+dependency cycles, blocks transitions, and derives Epic status', async () => {
    const actor = await person(target(), 'owner');
    const api = workApi(target(), actor);
    const base = newItem(actor.userId);

    const epic = await json<ItemDetail>(await api('POST', '/work-items', { ...base, typeKey: 'epic', title: 'Epic root' }), 201);
    const childA = await json<ItemDetail>(await api('POST', '/work-items', { ...base, parentId: epic.id, title: 'Task A' }), 201);
    const childB = await json<ItemDetail>(await api('POST', '/work-items', { ...base, parentId: epic.id, title: 'Task B' }), 201);

    // Epic cannot be manually transitioned or placed under a parent.
    await expectErrorEnvelope(
      await api('POST', `/work-items/${epic.id}/transition`, { expectedVersion: 1, category: 'done' }),
      'conflict',
    );
    await expectErrorEnvelope(
      await api('POST', '/work-items', { ...base, typeKey: 'epic', parentId: childA.id }),
      'conflict',
    );
    // Epic cannot be a direct blocker.
    await expectErrorEnvelope(
      await api('PUT', `/work-items/${childA.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [epic.id],
        relatedIds: [],
        duplicateOfId: null,
      }),
      'conflict',
    );

    // childA requires childB -> childA is blocked and cannot transition to done.
    const blockedA = await json<ItemDetail>(
      await api('PUT', `/work-items/${childA.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [childB.id],
        relatedIds: [],
        duplicateOfId: null,
      }),
      200,
    );
    expect(blockedA.isBlocked).toBe(true);
    await expectErrorEnvelope(
      await api('POST', `/work-items/${childA.id}/transition`, { expectedVersion: 2, category: 'done' }),
      'conflict',
    );

    // SYS-04: reparenting childA under childB would form cycle (childB -> childA via parent AND childA -> childB via requires).
    await expectErrorEnvelope(
      await api('POST', `/work-items/${childA.id}/reparent`, { expectedVersion: 2, parentId: childB.id }),
      'conflict',
    );

    // Complete childB -> Epic becomes in_progress; childA is unblocked and can complete -> Epic becomes done.
    await json<ItemDetail>(await api('POST', `/work-items/${childB.id}/transition`, { expectedVersion: 1, category: 'done' }), 200);
    expect((await json<ItemDetail>(await api('GET', `/work-items/${epic.id}`), 200)).category).toBe('in_progress');
    await json<ItemDetail>(await api('POST', `/work-items/${childA.id}/transition`, { expectedVersion: 2, category: 'done' }), 200);
    expect((await json<ItemDetail>(await api('GET', `/work-items/${epic.id}`), 200)).category).toBe('done');

    // Duplicate chain rejection.
    const itemX = await json<ItemDetail>(await api('POST', '/work-items', { ...base, title: 'X' }), 201);
    const itemY = await json<ItemDetail>(await api('POST', '/work-items', { ...base, title: 'Y' }), 201);
    const itemZ = await json<ItemDetail>(await api('POST', '/work-items', { ...base, title: 'Z' }), 201);
    await json(
      await api('PUT', `/work-items/${itemY.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [itemX.id],
        duplicateOfId: itemX.id,
      }),
      200,
    );
    const peer = await json<ItemDetail>(await api('GET', `/work-items/${itemX.id}`), 200);
    expect(peer.relatedIds).toEqual([itemY.id]);
    expect(peer.version).toBe(itemX.version + 1);
    await expectErrorEnvelope(await api('PATCH', `/work-items/${itemX.id}`, {
      expectedVersion: itemX.version, changes: { title: 'Stale update' },
    }), 'conflict');
    await expectErrorEnvelope(
      await api('PUT', `/work-items/${itemZ.id}/links`, {
        expectedVersion: 1,
        productIds: [],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: itemY.id,
      }),
      'conflict',
    );
  });

  test('schedules, filters, focus, keyset pagination, archive, and private ACL isolation', async () => {
    const { owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);
    const adminApi = workApi(target(), admin);
    const guestApi = workApi(target(), guest);

    // Schedule validation: bad calendar date and startOn > dueOn.
    await expectErrorEnvelope(
      await ownerApi('POST', '/work-items', { ...newItem(owner.userId), dueOn: '2026-02-30' }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('POST', '/work-items', { ...newItem(owner.userId), startOn: '2026-12-20', dueOn: '2026-12-10' }),
      'invalid_request',
    );

    const privProj = await json<{ id: string }>(await ownerApi('POST', '/projects', newProject(owner.userId)), 201);
    const privItem = await json<ItemDetail>(
      await ownerApi('POST', '/work-items', { ...newItem(owner.userId), projectId: privProj.id, title: 'Private work', dueOn: '2026-12-05' }),
      201,
    );

    // SYS-02: admin non-member cannot see private project or its items.
    await expectErrorEnvelope(await adminApi('GET', `/work-items/${privItem.id}`), 'not_found');
    await expectErrorEnvelope(await adminApi('GET', `/work-items?focusKind=project&focusId=${privProj.id}`), 'not_found');

    // Half focus pair and conflicting filter dimensions rejected with 400.
    await expectErrorEnvelope(await ownerApi('GET', '/work-items?focusKind=project'), 'invalid_request');
    await expectErrorEnvelope(
      await ownerApi('GET', `/work-items?projectId=${privProj.id}&isUnassignedToProject=true`),
      'invalid_request',
    );

    // Pagination + sort=dueOn nulls last + cursor bound to query and user.
    const a = await json<ItemDetail>(await memberApi('POST', '/work-items', { ...newItem(member.userId), title: 'Due early', dueOn: '2026-12-01' }), 201);
    const b = await json<ItemDetail>(await memberApi('POST', '/work-items', { ...newItem(member.userId), title: 'Due later', dueOn: '2026-12-15' }), 201);
    const c = await json<ItemDetail>(await memberApi('POST', '/work-items', { ...newItem(member.userId), title: 'No due', dueOn: null }), 201);

    const p1 = await json<ItemPage>(await memberApi('GET', '/work-items?isUnassignedToProject=true&sort=dueOn&limit=2'), 200);
    expect(p1.data.map((r) => r.id)).toEqual([a.id, b.id]);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await json<ItemPage>(
      await memberApi('GET', `/work-items?isUnassignedToProject=true&sort=dueOn&limit=2&cursor=${p1.nextCursor}`),
      200,
    );
    expect(p2.data.map((r) => r.id)).toEqual([c.id]);
    expect(p2.nextCursor).toBeNull();

    // Cursor reuse with different filter or different user fails with 400.
    await expectErrorEnvelope(
      await memberApi('GET', `/work-items?sort=-dueOn&limit=2&cursor=${p1.nextCursor}`),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('GET', `/work-items?isUnassignedToProject=true&sort=dueOn&limit=2&cursor=${p1.nextCursor}`),
      'invalid_request',
    );

    // Archive hides by default, appears in archive=only, blocks edits until restored.
    await json(await memberApi('PATCH', `/work-items/${c.id}`, { expectedVersion: 1, changes: { isArchived: true } }), 200);
    await expectErrorEnvelope(
      await memberApi('PATCH', `/work-items/${c.id}`, { expectedVersion: 2, changes: { title: 'Edited archived' } }),
      'conflict',
    );
    const onlyArchived = await json<ItemPage>(await memberApi('GET', '/work-items?archive=only'), 200);
    expect(onlyArchived.data.map((r) => r.id)).toEqual([c.id]);

    // Guest cannot create or move items; can edit assigned item title.
    await expectErrorEnvelope(await guestApi('POST', '/work-items', newItem(guest.userId)), 'permission_denied');
    const guestItem = await json<ItemDetail>(await memberApi('POST', '/work-items', newItem(guest.userId)), 201);
    await json(await guestApi('PATCH', `/work-items/${guestItem.id}`, { expectedVersion: 1, changes: { title: 'Guest update' } }), 200);
    await expectErrorEnvelope(
      await guestApi('POST', `/work-items/${guestItem.id}/move`, { expectedVersion: 2, projectId: null, teamId: null }),
      'permission_denied',
    );
  });
});
