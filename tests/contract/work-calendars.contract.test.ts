import { expect, test } from 'bun:test';
import { describeContract, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles } from './org-fixtures.ts';
import { newItem, newProject, newProduct, workApi, type WorkRow } from './work-v7-fixtures.ts';

describeContract('tasks', (target) => {
  test('personal calendars opt in independently and recheck each source before deduplication', async () => {
    const { owner, member } = await orgWithRoles(target());
    const admin = workApi(target(), owner);
    const api = workApi(target(), member);
    const product = await json<WorkRow>(await admin('POST', '/products', {
      ...newProduct(owner.userId), visibility: 'private', memberIds: [member.userId],
    }), 201);
    const project = await json<WorkRow>(await admin('POST', '/projects', {
      ...newProject(owner.userId), memberIds: [member.userId],
    }), 201);
    const item = await json<WorkRow>(await api('POST', '/work-items', {
      ...newItem(member.userId), projectId: project.id, productIds: [product.id], dueOn: '2027-06-15',
    }), 201);
    const range = '/me/work-calendar-markers?fromOn=2027-06-15&toOn=2027-06-15';
    const markers = async (request = api) => (await json<{ data: { itemId: string }[] }>(
      await request('GET', range), 200,
    )).data.map(row => row.itemId);
    expect(await markers()).toEqual([]);
    const paths = ['product/' + product.id, 'project/' + project.id, 'item/' + item.id]
      .map(source => '/me/work-calendars/' + source);
    for (const path of paths) {
      expect(await json(await api('GET', path), 200)).toEqual({ enabled: false });
      for (let n = 0; n < 2; n++) expect((await api('PUT', path)).status).toBe(204);
      expect(await json(await api('GET', path), 200)).toEqual({ enabled: true });
      expect(await markers()).toEqual([item.id]);
    }
    expect(await markers(admin)).toEqual([]);
    for (const path of paths.slice(1)) {
      for (let n = 0; n < 2; n++) expect((await api('DELETE', path)).status).toBe(204);
      expect(await markers()).toEqual([item.id]);
    }
    await json(await admin('PATCH', '/products/' + product.id, {
      expectedVersion: product.version, changes: { memberIds: [] },
    }), 200);
    expect(await markers()).toEqual([]);
    await expectErrorEnvelope(await api('PUT', paths[0]!), 'not_found');
    expect((await api('DELETE', paths[0]!)).status).toBe(204);
  }, 30000);
});
