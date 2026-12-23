import { expect, test, setDefaultTimeout } from 'bun:test';
import { workFixtures } from './work-fixtures.ts';
import { describeContract, expectErrorEnvelope } from './harness.ts';
import { api, json, orgWithRoles, type Page } from './org-fixtures.ts';
import { newItem, newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';
import { syncOrgTuples } from './workspace-fixtures.ts';

setDefaultTimeout(30000);

interface Summary extends WorkRow {
  facets: {
    products: { value: string; label: string }[];
    features: { value: string; label: string }[];
    sprints: { value: string; label: string }[];
    description: string;
    sources: string[];
    fields: Record<string, unknown>;
  };
}

describeContract('tasks', target => {
  test('work search considers descriptions and labels, escaping SQL wildcards, before pagination', async () => {
    const { owner } = await orgWithRoles(target());
    const call = workApi(target(), owner);
    const seed = (title: string, description: string, labels: string[]) => call('POST', '/work-items', {
      ...newItem(owner.userId), title, description, labels,
    }).then(r => json<WorkRow>(r, 201));
    const a = await seed('One', 'Client 50%_OFF', []);
    const b = await seed('Two', '', ['50%_off']);
    await seed('Three', '50 percent off', ['50xyzoff']);
    const lookup = (cursor = '') => call('GET', '/work-items?q=50%25_off&sort=key&limit=1' + cursor)
      .then(r => json<Page<Summary>>(r, 200));
    const first = await lookup();
    expect(first.data.map(row => row.id)).toEqual([a.id]);
    expect(first.nextCursor).toBeTruthy();
    const second = await lookup('&cursor=' + encodeURIComponent(first.nextCursor!));
    expect(second.data.map(row => row.id)).toEqual([b.id]);
    expect(second.nextCursor).toBeNull();
  });

  test('registry options include all authorized reasons once and omit private product and feature metadata', async () => {
    const { owner, member } = await orgWithRoles(target());
    const call = workApi(target(), owner);
    const project = await json<WorkRow>(await call('POST', '/projects', {
      ...newProject(owner.userId), visibility: 'company',
    }), 201);
    const product = await json<WorkRow>(await call('POST', '/products', {
      ...newProduct(owner.userId), visibility: 'private', name: 'Hidden roadmap',
    }), 201);
    const visible = await json<WorkRow>(await call('POST', '/products', newProduct(owner.userId)), 201);
    const feature = await json<WorkRow>(await call('POST', '/products/' + product.id + '/features', {
      name: 'Private feature', areaId: null,
    }), 201);
    const item = await json<WorkRow>(await call('POST', '/work-items', {
      ...newItem(owner.userId), projectId: project.id, productIds: [product.id, visible.id],
      featureIds: [feature.id], description: 'Deliver copy', fieldValues: { points: 0, channel: 'Social' },
    }), 201);
    const sprint = await json<WorkRow>(await call('POST', '/projects/' + project.id + '/sprints', {
      name: 'Launch', goal: '', startsOn: '2026-12-01', endsOn: '2026-12-14', itemIds: [item.id],
    }), 201);
    const find = async (reader: typeof call) => {
      const results = await json<Page<Summary>>(await reader('GET', '/work-items?projectId=' + project.id), 200);
      return results.data.find(entry => entry.id === item.id)!;
    };
    const row = await find(call);
    expect(row.facets).toMatchObject({
      description: 'Deliver copy', sources: ['personal'], fields: { points: 0, channel: 'Social' },
      sprints: [{ value: sprint.id, label: 'Launch' }], features: [{ value: feature.id, label: 'Private feature' }],
    });
    expect(row.facets.products).toHaveLength(2);
    const other = await find(workApi(target(), member));
    expect(other.facets.products).toEqual([{ value: visible.id, label: 'Achilles' }]);
    expect(other.facets.features).toEqual([]);
    expect(JSON.stringify(other)).not.toContain(product.id);
    expect(JSON.stringify(other)).not.toContain(feature.id);
  });

  test('a visible item does not reveal a restricted origin through facets or source filters', async () => {
    const { orgId, owner, admin } = await orgWithRoles(target());
    await syncOrgTuples(target(), orgId);
    const doc = await json<WorkRow>(await api(target(), 'POST', '/v1/workspace/assets', {
      cookie: owner.cookie, body: { kind: 'doc', title: 'Private' },
    }), 201);
    const origin = await json<{ targetId: string }>(await workApi(target(), owner)('POST', '/work-captures', {
      targetKind: 'work_item', captureId: Bun.randomUUIDv7(), draft: newItem(owner.userId),
      source: { sourceModule: 'workspace', resourceType: 'document', resourceId: doc.id },
    }), 201);
    const asAdmin = workApi(target(), admin);
    const list = async (query: string) => json<Page<Summary>>(await asAdmin('GET', '/work-items' + query), 200);
    expect((await list('?source=workspace')).data).toHaveLength(0);
    expect((await list('')).data.find(row => row.id === origin.targetId)?.facets.sources).toEqual([]);
    const live = await json<Page<Summary>>(await workApi(target(), owner)('GET', '/work-items?source=docs'), 200);
    expect(live.data[0]?.facets.sources).toContain('workspace');
  });

  test('a saved query keeps symbolic values and nested display options, rejects focus and unbounded shapes', async () => {
    const { owner, member } = await orgWithRoles(target());
    const call = workApi(target(), owner);
    const where = { kind: 'any', children: [
      { kind: 'rule', field: 'assignee', op: '=', values: ['currentUser()'] },
      { kind: 'all', not: true, children: [{ kind: 'rule', field: 'due', op: '<', values: ['today()'] }] },
    ] };
    const explorer = {
      where, order: [{ field: 'priority', direction: 'desc' }],
      groups: [{ field: 'team', bucket: 'value', direction: 'asc' }, { field: 'due', bucket: 'month', direction: 'desc' }],
    };
    const create = (config: unknown) => call('POST', '/work-views', {
      name: 'Follow up', filters: { explorer: config }, sort: 'dueOn', columns: ['priority'], layout: 'timeline',
    });
    const view = await json<WorkRow>(await create(explorer), 201);
    expect(await json(await call('GET', '/work-views/' + view.id), 200)).toMatchObject({ filters: { explorer } });
    await expectErrorEnvelope(await workApi(target(), member)('GET', '/work-views/' + view.id), 'not_found');
    for (const bad of [
      { ...explorer, focusId: 'x' }, { ...explorer, rows: [] }, { ...explorer, groups: [...explorer.groups, explorer.groups[0]] },
      { ...explorer, where: { kind: 'all', children: [{ kind: 'rule', field: 'focusKind', op: '=', values: ['a'] }] } },
      { ...explorer, where: { kind: 'all', children: new Array(200).fill({ kind: 'rule', field: 'due', op: 'IS EMPTY', values: [] }) } },
    ]) await expectErrorEnvelope(await create(bad), 'invalid_request');
    const oversize = { ...explorer, where: { kind: 'all', children: new Array(300).fill(where.children[0]) } };
    await expectErrorEnvelope(await create(oversize), 'payload_too_large');
  });

  test('archive filters include the state of the containing project, restoring never edits the items', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const call = workApi(target(), owner);
    const project = await json<WorkRow>(await call('POST', '/projects', {
      ...newProject(owner.userId), visibility: 'company',
    }), 201);
    const itemId = await workFixtures(target).seedTask(orgId, owner.userId, {
      projectId: project.id, key: 'Q4L-12', title: 'Dispatch launch copy', category: 'done',
    });
    const handover = await json<WorkRow>(await call('POST', '/projects/' + project.id + '/handovers', {
      recipientId: member.userId, summary: 'Ready', proof: 'https://evidence.test/review',
      riskAcceptanceNote: null, reviewOn: null,
    }), 201);
    await json(await workApi(target(), member)('POST', '/handovers/' + handover.id + '/decide', {
      expectedVersion: 1, decision: 'accept', reason: 'All verified',
    }), 200);
    const archived = await json<WorkRow>(await call('POST', '/projects/' + project.id + '/archive',
      { expectedVersion: 2 }), 200);
    const ids = async (archive = '') => (await json<Page<Summary>>(await call('GET',
      '/work-items?projectId=' + project.id + archive), 200)).data.map(row => row.id);
    expect(await ids()).toEqual([]);
    expect(await ids('&archive=only')).toEqual([itemId]);
    expect(await ids('&archive=include')).toEqual([itemId]);
    await json(await call('POST', '/projects/' + project.id + '/restore', { expectedVersion: archived.version }), 200);
    expect(await ids()).toEqual([itemId]);
    expect(await ids('&archive=only')).toEqual([]);
  });
});
