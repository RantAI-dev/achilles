import { describe, expect, test } from 'bun:test';
import {
  actorFor,
  createHarness,
  createOutsider,
  errorOf,
  json,
  seedProject,
  type Harness,
} from './harness';

function addItem(h: Harness, actorId: string, projectId: string | null, title: string): string {
  return h.state().createItem(title, actorId, actorId, projectId, null).id;
}

describe('work delivery sprints on the demo handlers', () => {
  test('project scope, single active sprint, snapshots and replay-safe carry-over', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const admin = actorFor(h.store, 'chris@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');
    const guest = actorFor(h.store, 'taylor@northstar.test');
    const outsider = createOutsider(h.store);

    const projectA = seedProject(h, { key: 'SPA', leadId: owner.userId });
    const projectB = seedProject(h, { key: 'SPB', leadId: owner.userId });
    const privateProject = seedProject(h, {
      key: 'SPP',
      leadId: owner.userId,
      visibility: 'private',
      memberIds: [],
    });
    const a1 = addItem(h, owner.userId, projectA.id, 'Sprint item done');
    const a2 = addItem(h, owner.userId, projectA.id, 'Sprint item carry');
    const a3 = addItem(h, owner.userId, projectA.id, 'Sprint item replace');
    const b1 = addItem(h, owner.userId, projectB.id, 'Foreign item');
    const standalone = addItem(h, owner.userId, null, 'Standalone item');

    expect(
      (
        await errorOf(
          await h.call(owner, 'POST', `/v1/projects/${projectA.id}/sprints`, {
            name: 'Bad foreign',
            goal: '',
            startsOn: '2026-12-01',
            endsOn: '2026-12-14',
            itemIds: [b1],
          }),
          409
        )
      ).code
    ).toBe('conflict');
    expect(
      (
        await errorOf(
          await h.call(owner, 'POST', `/v1/projects/${projectA.id}/sprints`, {
            name: 'Bad standalone',
            goal: '',
            startsOn: '2026-12-01',
            endsOn: '2026-12-14',
            itemIds: [standalone],
          }),
          409
        )
      ).code
    ).toBe('conflict');
    expect(
      (
        await errorOf(
          await h.call(member, 'POST', `/v1/projects/${projectA.id}/sprints`, {
            name: 'Member sprint',
            goal: '',
            startsOn: '2026-12-01',
            endsOn: '2026-12-14',
            itemIds: [],
          }),
          403
        )
      ).code
    ).toBe('permission_denied');
    expect((await h.call(guest, 'GET', `/v1/projects/${projectA.id}/sprints`)).status).toBe(404);
    expect((await h.call(admin, 'GET', `/v1/projects/${privateProject.id}/sprints`)).status).toBe(404);

    const sprintKey = crypto.randomUUID();
    const sprintBody = {
      name: 'Sprint 8',
      goal: 'Core delivery',
      startsOn: '2026-12-01',
      endsOn: '2026-12-14',
      itemIds: [a1, a2],
    };
    const sprint1 = await json<{
      id: string;
      status: string;
      version: number;
      itemIds: string[];
      projectId: string;
    }>(
      await h.call(owner, 'POST', `/v1/projects/${projectA.id}/sprints`, sprintBody, {
        key: sprintKey,
      }),
      201
    );
    expect(sprint1).toMatchObject({ status: 'planned', version: 1, projectId: projectA.id });
    expect([...sprint1.itemIds].sort()).toEqual([a1, a2].sort());
    expect(
      await json(
        await h.call(owner, 'POST', `/v1/projects/${projectA.id}/sprints`, sprintBody, {
          key: sprintKey,
        }),
        201
      )
    ).toEqual(sprint1);

    const sprint2 = await json<{ id: string; version: number }>(
      await h.call(owner, 'POST', `/v1/projects/${projectA.id}/sprints`, {
        name: 'Sprint 9',
        goal: 'Follow-up',
        startsOn: '2026-12-15',
        endsOn: '2026-12-28',
        itemIds: [],
      }),
      201
    );
    const sprintB = await json<{ id: string }>(
      await h.call(owner, 'POST', `/v1/projects/${projectB.id}/sprints`, {
        name: 'Project B sprint',
        goal: '',
        startsOn: '2026-12-15',
        endsOn: '2026-12-28',
        itemIds: [],
      }),
      201
    );

    const started = await json<{
      sprint: { status: string; version: number };
      startSnapshots: unknown[];
    }>(await h.call(owner, 'POST', `/v1/sprints/${sprint1.id}/start`, { expectedVersion: 1 }), 200);
    expect(started.sprint).toMatchObject({ status: 'active', version: 2 });
    expect(started.startSnapshots).toHaveLength(2);
    expect(
      (
        await errorOf(
          await h.call(owner, 'POST', `/v1/sprints/${sprint2.id}/start`, {
            expectedVersion: 1,
          }),
          409
        )
      ).code
    ).toBe('conflict');

    h.state().items.get(a1)!.category = 'done';

    expect(
      (
        await errorOf(
          await h.call(owner, 'POST', `/v1/sprints/${sprint1.id}/finish`, {
            expectedVersion: 2,
            nextSprintId: sprintB.id,
          }),
          409
        )
      ).code
    ).toBe('conflict');
    expect(
      (
        await errorOf(
          await h.call(owner, 'POST', `/v1/sprints/${sprint1.id}/finish`, {
            expectedVersion: 99,
            nextSprintId: sprint2.id,
          }),
          409
        )
      ).code
    ).toBe('conflict');

    const finishKey = crypto.randomUUID();
    const finishBody = { expectedVersion: 2, nextSprintId: sprint2.id };
    const finished = await json<{
      sprint: { status: string; version: number; itemIds: string[] };
      completedItemIds: string[];
      carriedItemIds: string[];
      finishSnapshots: unknown[];
    }>(
      await h.call(owner, 'POST', `/v1/sprints/${sprint1.id}/finish`, finishBody, {
        key: finishKey,
      }),
      200
    );
    expect(finished.sprint).toMatchObject({
      status: 'finished',
      version: 3,
      itemIds: [a1],
    });
    expect(finished.completedItemIds).toEqual([a1]);
    expect(finished.carriedItemIds).toEqual([a2]);
    expect(finished.finishSnapshots).toHaveLength(2);
    expect(
      await json(
        await h.call(owner, 'POST', `/v1/sprints/${sprint1.id}/finish`, finishBody, {
          key: finishKey,
        }),
        200
      )
    ).toEqual(finished);

    const sprint2After = await json<{
      sprint: { itemIds: string[]; version: number };
    }>(await h.call(owner, 'GET', `/v1/sprints/${sprint2.id}`), 200);
    expect(sprint2After.sprint.itemIds).toEqual([a2]);
    expect(sprint2After.sprint.version).toBe(2);

    await json(
      await h.call(owner, 'POST', `/v1/sprints/${sprint2.id}/start`, { expectedVersion: 2 }),
      200
    );
    const finished2 = await json<{
      sprint: { itemIds: string[] };
      carriedItemIds: string[];
    }>(
      await h.call(owner, 'POST', `/v1/sprints/${sprint2.id}/finish`, {
        expectedVersion: 3,
        nextSprintId: null,
      }),
      200
    );
    expect(finished2.sprint.itemIds).toEqual([]);
    expect(finished2.carriedItemIds).toEqual([a2]);

    const sprint3 = await json<{ id: string; version: number }>(
      await h.call(owner, 'POST', `/v1/projects/${projectA.id}/sprints`, {
        name: 'Sprint 10',
        goal: '',
        startsOn: '2026-12-29',
        endsOn: '2027-01-10',
        itemIds: [],
      }),
      201
    );
    const replaced = await json<{ sprint: { itemIds: string[]; version: number } }>(
      await h.call(owner, 'PUT', `/v1/sprints/${sprint3.id}/items`, {
        expectedVersion: 1,
        itemIds: [a3],
      }),
      200
    );
    expect(replaced.sprint).toMatchObject({ itemIds: [a3], version: 2 });
    expect(
      (
        await errorOf(
          await h.call(owner, 'PUT', `/v1/sprints/${sprint1.id}/items`, {
            expectedVersion: 3,
            itemIds: [],
          }),
          409
        )
      ).code
    ).toBe('conflict');

    expect(
      (await h.call(outsider, 'GET', `/v1/projects/${projectA.id}/sprints`)).status
    ).toBe(404);
    expect((await h.call(outsider, 'GET', `/v1/sprints/${sprint1.id}`)).status).toBe(404);
  });
});
