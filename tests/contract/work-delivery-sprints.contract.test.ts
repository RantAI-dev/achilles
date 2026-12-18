import { expect, setDefaultTimeout, test } from 'bun:test';
import { exec } from './fixtures.ts';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person } from './org-fixtures.ts';
import { newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface WorkSprint {
  id: string;
  projectId: string;
  name: string;
  status: string;
  startsOn: string;
  endsOn: string;
  itemIds: string[];
  version: number;
}

interface SprintSnapshot {
  itemId: string;
  itemKey: string;
  itemCategory: string;
  carriedToSprintId: string | null;
  completedAt: string | null;
}

interface WorkSprintDetail {
  sprint: WorkSprint;
  startSnapshots: SprintSnapshot[];
  finishSnapshots: SprintSnapshot[];
  carriedItemIds: string[];
  completedItemIds: string[];
}

async function createTaskViaRequest(
  api: ReturnType<typeof workApi>,
  assigneeId: string,
  projectId: string | null,
  title: string,
): Promise<string> {
  const req = await json<{ id: string }>(
    await api('POST', '/work-requests', {
      title,
      description: '',
      projectId,
      destinationTeamId: null,
      priority: 'medium',
      sourceKind: null,
      sourceId: null,
    }),
    201,
  );
  const accepted = await json<{ resultItemId: string }>(
    await api('POST', `/work-requests/${req.id}/decide`, {
      expectedVersion: 1,
      decision: 'accept',
      assigneeId,
      projectId,
      destinationTeamId: null,
      priority: null,
      reason: null,
      duplicateOfId: null,
    }),
    200,
  );
  return accepted.resultItemId;
}

async function markDone(orgId: string, taskId: string): Promise<void> {
  await exec(
    "WITH _ AS (SELECT set_config('achilles.work_org', $1, true)) " +
      "UPDATE tasks SET category = 'done' WHERE org_id = $1::uuid AND id = $2::uuid",
    orgId,
    taskId,
  );
}

describeContract('tasks', (target) => {
  test('sprints enforce project scope, single active sprint, snapshots, replay-safe carry-over and ACLs', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);
    const guestApi = workApi(target(), guest);

    const projectA = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), key: 'SPA', visibility: 'company' }),
      201,
    );
    const projectB = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), key: 'SPB', visibility: 'company' }),
      201,
    );
    const privateProj = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), key: 'SPP', visibility: 'private' }),
      201,
    );

    const taskA1 = await createTaskViaRequest(ownerApi, owner.userId, projectA.id, 'Sprint item done');
    const taskA2 = await createTaskViaRequest(ownerApi, owner.userId, projectA.id, 'Sprint item carry');
    const taskB1 = await createTaskViaRequest(ownerApi, owner.userId, projectB.id, 'Foreign project item');
    const standalone = await createTaskViaRequest(ownerApi, owner.userId, null, 'Standalone item');

    // Foreign project item and standalone item MUST be rejected (SYS-12).
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${projectA.id}/sprints`, {
        name: 'Bad foreign sprint',
        goal: '',
        startsOn: '2026-12-01',
        endsOn: '2026-12-14',
        itemIds: [taskB1],
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${projectA.id}/sprints`, {
        name: 'Bad standalone sprint',
        goal: '',
        startsOn: '2026-12-01',
        endsOn: '2026-12-14',
        itemIds: [standalone],
      }),
      'conflict',
    );

    // Regular member and guest cannot create sprints.
    await expectErrorEnvelope(
      await memberApi('POST', `/projects/${projectA.id}/sprints`, {
        name: 'Member sprint',
        goal: '',
        startsOn: '2026-12-01',
        endsOn: '2026-12-14',
        itemIds: [],
      }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await guestApi('GET', `/projects/${projectA.id}/sprints`),
      'not_found',
    );

    // Non-member org admin cannot see or manage private project sprints.
    const privSprint = await json<WorkSprint>(
      await ownerApi('POST', `/projects/${privateProj.id}/sprints`, {
        name: 'Private Sprint 1',
        goal: 'Confidential',
        startsOn: '2026-12-01',
        endsOn: '2026-12-14',
        itemIds: [],
      }),
      201,
    );
    await expectErrorEnvelope(await adminApi('GET', `/projects/${privateProj.id}/sprints`), 'not_found');
    await expectErrorEnvelope(await adminApi('GET', `/sprints/${privSprint.id}`), 'not_found');

    // Plan Sprint 1 and Sprint 2 in Project A, and one sprint in Project B.
    const sprint1 = await json<WorkSprint>(
      await ownerApi('POST', `/projects/${projectA.id}/sprints`, {
        name: 'Sprint 8',
        goal: 'Core delivery',
        startsOn: '2026-12-01',
        endsOn: '2026-12-14',
        itemIds: [taskA1, taskA2],
      }),
      201,
    );
    expectCamelCaseKeys(sprint1);
    expect(sprint1).toMatchObject({ status: 'planned', version: 1 });
    expect(sprint1.itemIds.sort()).toEqual([taskA1, taskA2].sort());

    const sprint2 = await json<WorkSprint>(
      await ownerApi('POST', `/projects/${projectA.id}/sprints`, {
        name: 'Sprint 9',
        goal: 'Follow-up',
        startsOn: '2026-12-15',
        endsOn: '2026-12-28',
        itemIds: [],
      }),
      201,
    );
    const sprintB = await json<WorkSprint>(
      await ownerApi('POST', `/projects/${projectB.id}/sprints`, {
        name: 'Project B Sprint',
        goal: '',
        startsOn: '2026-12-15',
        endsOn: '2026-12-28',
        itemIds: [],
      }),
      201,
    );

    // Start Sprint 1 -> freezes start snapshot; starting Sprint 2 concurrently fails with 409.
    const started = await json<WorkSprintDetail>(
      await ownerApi('POST', `/sprints/${sprint1.id}/start`, { expectedVersion: 1 }),
      200,
    );
    expectCamelCaseKeys(started);
    expect(started.sprint).toMatchObject({ status: 'active', version: 2 });
    expect(started.startSnapshots).toHaveLength(2);

    await expectErrorEnvelope(
      await ownerApi('POST', `/sprints/${sprint2.id}/start`, { expectedVersion: 1 }),
      'conflict',
    );

    // Complete taskA1; leave taskA2 open.
    await markDone(orgId, taskA1);

    // Carrying into a foreign-project sprint or with stale version fails with 409.
    await expectErrorEnvelope(
      await ownerApi('POST', `/sprints/${sprint1.id}/finish`, {
        expectedVersion: 2,
        nextSprintId: sprintB.id,
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/sprints/${sprint1.id}/finish`, {
        expectedVersion: 99,
        nextSprintId: sprint2.id,
      }),
      'conflict',
    );

    // Finish Sprint 1 carrying unfinished items to Sprint 2; replay with same key does not double-carry (SYS-12).
    const finishKey = Bun.randomUUIDv7();
    const finishBody = { expectedVersion: 2, nextSprintId: sprint2.id };
    const finished = await json<WorkSprintDetail>(
      await ownerApi('POST', `/sprints/${sprint1.id}/finish`, finishBody, finishKey),
      200,
    );
    expect(finished.sprint).toMatchObject({ status: 'finished', version: 3, itemIds: [taskA1] });
    expect(finished.completedItemIds).toEqual([taskA1]);
    expect(finished.carriedItemIds).toEqual([taskA2]);
    expect(finished.finishSnapshots).toHaveLength(2);

    expect(
      await json(await ownerApi('POST', `/sprints/${sprint1.id}/finish`, finishBody, finishKey), 200),
    ).toEqual(finished);

    const sprint2After = await json<WorkSprintDetail>(await ownerApi('GET', `/sprints/${sprint2.id}`), 200);
    expect(sprint2After.sprint.itemIds).toEqual([taskA2]);
    expect(sprint2After.sprint.version).toBe(2);

    // Start and finish Sprint 2 with nextSprintId: null -> returns open item to project backlog.
    await json(await ownerApi('POST', `/sprints/${sprint2.id}/start`, { expectedVersion: 2 }), 200);
    const finished2 = await json<WorkSprintDetail>(
      await ownerApi('POST', `/sprints/${sprint2.id}/finish`, { expectedVersion: 3, nextSprintId: null }),
      200,
    );
    expect(finished2.sprint.itemIds).toEqual([]);
    expect(finished2.carriedItemIds).toEqual([taskA2]);

    // Cross-org tenant isolation.
    const outsider = await person(target(), 'owner');
    await expectErrorEnvelope(
      await workApi(target(), outsider)('GET', `/projects/${projectA.id}/sprints`),
      'not_found',
    );
    await expectErrorEnvelope(await workApi(target(), outsider)('GET', `/sprints/${sprint1.id}`), 'not_found');
  });
});
