import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectErrorEnvelope } from './harness.ts';
import { json, person } from './org-fixtures.ts';
import { newItem, newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

describeContract('tasks', (target) => {
  test('moving clears sprint membership, while release conflicts preserve it', async () => {
    const owner = await person(target(), 'owner');
    const api = workApi(target(), owner);
    const project = await json<WorkRow>(await api('POST', '/projects', newProject(owner.userId)), 201);
    const product = await json<WorkRow>(await api('POST', '/products', newProduct(owner.userId)), 201);
    const create = (productIds: string[]) => api('POST', '/work-items', {
      ...newItem(owner.userId), projectId: project.id, productIds,
    }).then((response) => json<WorkRow>(response, 201));
    const planned = await create([product.id]);
    const movable = await create([]);
    const sprint = await json<WorkRow>(await api('POST', '/projects/' + project.id + '/sprints', {
      name: 'Launch', goal: '', startsOn: '2026-12-01', endsOn: '2026-12-14',
      itemIds: [planned.id, movable.id],
    }), 201);
    const members = async () => {
      const response = await api('GET', '/work-items?sprintId=' + sprint.id);
      return (await json<{ data: WorkRow[] }>(response, 200)).data.map((item) => item.id).sort();
    };
    expect(await members()).toEqual([planned.id, movable.id].sort());
    await json(await api('POST', '/products/' + product.id + '/releases', {
      name: '1.0', ownerId: owner.userId, plannedOn: '2026-12-15', notes: '', itemIds: [planned.id],
    }), 201);
    const move = (row: WorkRow) => api('POST', '/work-items/' + row.id + '/move', {
      expectedVersion: row.version, projectId: null, teamId: null,
    });
    await expectErrorEnvelope(await move(planned), 'conflict');
    expect(await json(await move(movable), 200)).toMatchObject({ key: movable.key, projectId: null });
    expect(await members()).toEqual([planned.id]);
  });
});
