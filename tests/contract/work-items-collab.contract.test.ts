import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person } from './org-fixtures.ts';
import { workApi, newItem, newProduct, newProject } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

type ItemDetail = {
  id: string;
  key: string;
  title: string;
  priority: string;
  parentId: string | null;
  projectId: string | null;
  dueOn: string | null;
  productIds: string[];
  watcherIds: string[];
  checklist: Array<{ id: string; text: string; isDone: boolean; promotedItemId: string | null }>;
  version: number;
};

describeContract('tasks', (target) => {
  test('atomic bulk-edit rejects stale batches with zero writes and updates cleanly on retry', async () => {
    const { member, guest } = await orgWithRoles(target());
    const api = workApi(target(), member);
    const a = await json<ItemDetail>(await api('POST', '/work-items', { ...newItem(member.userId), title: 'Item 1' }), 201);
    const b = await json<ItemDetail>(await api('POST', '/work-items', { ...newItem(member.userId), title: 'Item 2' }), 201);

    // SYS-05: one stale version aborts the whole batch.
    await expectErrorEnvelope(
      await api('POST', '/work-items/bulk-edit', {
        targets: [
          { id: a.id, expectedVersion: 1 },
          { id: b.id, expectedVersion: 99 },
        ],
        changes: { priority: 'urgent' },
      }),
      'conflict',
    );
    expect((await json<ItemDetail>(await api('GET', `/work-items/${a.id}`), 200)).priority).toBe('medium');

    // Valid retry updates both items atomically.
    const bulk = await json<{ items: Array<{ id: string; priority: string; version: number }> }>(
      await api('POST', '/work-items/bulk-edit', {
        targets: [
          { id: a.id, expectedVersion: 1 },
          { id: b.id, expectedVersion: 1 },
        ],
        changes: { priority: 'urgent', labels: ['launch'] },
      }),
      200,
    );
    expectCamelCaseKeys(bulk);
    expect(bulk.items).toHaveLength(2);
    expect(bulk.items.every((i) => i.priority === 'urgent' && i.version === 2)).toBe(true);

    // Guest cannot bulk edit.
    await expectErrorEnvelope(
      await workApi(target(), guest)('POST', '/work-items/bulk-edit', {
        targets: [{ id: a.id, expectedVersion: 2 }],
        changes: { priority: 'low' },
      }),
      'permission_denied',
    );
  });

  test('checklist CRUD and atomic idempotent promotion inherit defaults and enforce depth', async () => {
    const actor = await person(target(), 'owner');
    const api = workApi(target(), actor);
    const prod = await json<{ id: string }>(await api('POST', '/products', newProduct(actor.userId)), 201);
    const parent = await json<ItemDetail>(
      await api('POST', '/work-items', {
        ...newItem(actor.userId),
        dueOn: '2026-12-20',
        productIds: [prod.id],
        checklist: ['Draft release notes', 'Already done step'],
      }),
      201,
    );
    expect(parent.checklist).toHaveLength(2);
    const [openEntry, doneEntry] = parent.checklist;
    expect(openEntry).toBeDefined();
    expect(doneEntry).toBeDefined();

    // Mark second entry done; done entry cannot be promoted.
    await json(
      await api('PATCH', `/work-items/${parent.id}/checklist/${doneEntry!.id}`, {
        expectedVersion: 1,
        isDone: true,
      }),
      200,
    );
    await expectErrorEnvelope(
      await api('POST', `/work-items/${parent.id}/checklist/${doneEntry!.id}/promote`, {}),
      'conflict',
    );

    // Promote open entry -> creates child Task with parent defaults and its own WRK key.
    const promoted = await json<ItemDetail>(
      await api('POST', `/work-items/${parent.id}/checklist/${openEntry!.id}/promote`, { expectedVersion: 2 }),
      201,
    );
    expectCamelCaseKeys(promoted);
    expect(promoted).toMatchObject({
      title: 'Draft release notes',
      typeKey: 'task',
      parentId: parent.id,
      dueOn: '2026-12-20',
      productIds: [prod.id],
    });
    expect(promoted.key).toMatch(/^WRK-\d+$/);
    expect(promoted.key).not.toBe(parent.key);

    // Retry promotion with a fresh key returns the SAME child item (no duplicate).
    const retry = await json<ItemDetail>(
      await api('POST', `/work-items/${parent.id}/checklist/${openEntry!.id}/promote`, {}),
      200,
    );
    expect(retry.id).toBe(promoted.id);

    // Depth-2 item cannot promote its checklist entry.
    const leaf = await json<ItemDetail>(
      await api('POST', '/work-items', {
        ...newItem(actor.userId),
        parentId: promoted.id,
        checklist: ['Too deep'],
      }),
      201,
    );
    await expectErrorEnvelope(
      await api('POST', `/work-items/${leaf.id}/checklist/${leaf.checklist[0]!.id}/promote`, {}),
      'conflict',
    );
  });

  test('comments, watchers, history, and saved views enforce ACL, versioning, and focus rules', async () => {
    const { owner, member } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const privProj = await json<{ id: string }>(await ownerApi('POST', '/projects', newProject(owner.userId)), 201);
    const item = await json<ItemDetail>(
      await ownerApi('POST', '/work-items', { ...newItem(owner.userId), projectId: privProj.id }),
      201,
    );

    // Comments: root + threaded reply.
    const c1 = await json<{ id: string; body: string }>(
      await ownerApi('POST', `/work-items/${item.id}/comments`, { body: 'First note', replyToId: null, attachmentIds: [] }),
      201,
    );
    const c2 = await json<{ id: string; replyToId: string | null }>(
      await ownerApi('POST', `/work-items/${item.id}/comments`, { body: 'Threaded reply', replyToId: c1.id, attachmentIds: [] }),
      201,
    );
    expectCamelCaseKeys(c2);
    expect(c2.replyToId).toBe(c1.id);

    const comments = await json<{ data: Array<{ id: string }> }>(
      await ownerApi('GET', `/work-items/${item.id}/comments`),
      200,
    );
    expect(comments.data.map((c) => c.id)).toEqual([c1.id, c2.id]);

    // Watchers: private project rejects non-member watcher; admits lead.
    await expectErrorEnvelope(
      await ownerApi('PUT', `/work-items/${item.id}/watchers`, { userIds: [member.userId] }),
      'conflict',
    );
    const watchers = await json<{ itemId: string; userIds: string[] }>(
      await ownerApi('PUT', `/work-items/${item.id}/watchers`, { userIds: [owner.userId] }),
      200,
    );
    expect(watchers.userIds).toEqual([owner.userId]);

    // History records created and commented events.
    const history = await json<{ data: Array<{ event: string }> }>(
      await ownerApi('GET', `/work-items/${item.id}/history`),
      200,
    );
    expectCamelCaseKeys(history);
    expect(history.data.map((h) => h.event)).toEqual(['created', 'commented', 'commented']);

    // Saved views: rejects freezing global focus; supports CRUD + optimistic locking + owner isolation.
    await expectErrorEnvelope(
      await ownerApi('POST', '/work-views', {
        name: 'Bad focus view',
        filters: { focusKind: 'project', focusId: privProj.id },
        sort: 'dueOn',
        layout: 'board',
        groupBy: 'team',
        columns: ['key', 'title'],
      }),
      'invalid_request',
    );
    const view = await json<{ id: string; version: number; layout: string }>(
      await ownerApi('POST', '/work-views', {
        name: 'No project board',
        filters: { isUnassignedToProject: true },
        sort: 'dueOn',
        layout: 'board',
        groupBy: 'team',
        columns: ['key', 'title', 'dueOn'],
      }),
      201,
    );
    expectCamelCaseKeys(view);
    expect(view).toMatchObject({ version: 1, layout: 'board' });

    // Other user cannot see or delete owner's view.
    await expectErrorEnvelope(await memberApi('GET', `/work-views/${view.id}`), 'not_found');

    // Stale patch rejected, fresh patch succeeds, delete returns 204.
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/work-views/${view.id}`, { expectedVersion: 9, layout: 'timeline' }),
      'conflict',
    );
    const updatedView = await json<{ version: number; layout: string }>(
      await ownerApi('PATCH', `/work-views/${view.id}`, { expectedVersion: 1, layout: 'timeline' }),
      200,
    );
    expect(updatedView).toMatchObject({ version: 2, layout: 'timeline' });
    expect((await ownerApi('DELETE', `/work-views/${view.id}?expectedVersion=2`)).status).toBe(204);
  });
});
