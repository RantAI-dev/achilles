import { expect, setDefaultTimeout, test } from 'bun:test';
import { workFixtures } from './work-fixtures.ts';
import { describeContract, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles } from './org-fixtures.ts';
import { newProject, workApi } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface WorkProject {
  id: string;
  key: string;
  name: string;
  state: string;
  version: number;
}

describeContract('tasks', (target) => {
  const { seedTask } = workFixtures(target);

  test('project lifecycle requires accepted handover before archive, restores to accepted and reopens with a reason', async () => {
    const { orgId, owner, admin, member } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);
    const project = await json<WorkProject>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'ARC',
        name: 'Archive lifecycle project',
        visibility: 'company',
      }),
      201,
    );
    expect(project).toMatchObject({ state: 'active', version: 1 });

    // Active projects cannot be archived or restored, even by an org admin before handover.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 1 }),
      'conflict',
    );
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 1 }),
      'conflict',
    );
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/restore`, { expectedVersion: 1 }),
      'conflict',
    );
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/reopen`, { expectedVersion: 1, reason: 'Too early' }),
      'conflict',
    );
    expect(await json<WorkProject>(await ownerApi('GET', `/projects/${project.id}`), 200)).toMatchObject({
      state: 'active',
      version: 1,
    });

    // A pending handover keeps the project active and unarchivable until the recipient accepts it.
    await seedTask(orgId, owner.userId, {
      projectId: project.id,
      key: 'ARC-1',
      title: 'Deliver archive package',
      category: 'done',
    });
    const handover = await json<{ id: string; status: string; version: number }>(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Package ready for acceptance',
        proof: 'https://evidence.test/archive-package',
        riskAcceptanceNote: null,
        reviewOn: null,
      }),
      201,
    );
    expect(handover).toMatchObject({ status: 'pending', version: 1 });
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 1 }),
      'conflict',
    );

    const acceptedHandover = await json<{ id: string; status: string; version: number }>(
      await memberApi('POST', `/handovers/${handover.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        reason: 'Verified',
      }),
      200,
    );
    expect(acceptedHandover).toMatchObject({ status: 'accepted', version: 2 });
    expect(await json<WorkProject>(await ownerApi('GET', `/projects/${project.id}`), 200)).toMatchObject({
      state: 'closed',
      version: 2,
    });

    // Archive requires Accepted and the current version; replaying the key and body is safe.
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 1 }),
      'conflict',
    );
    const archiveKey = Bun.randomUUIDv7();
    const archiveBody = { expectedVersion: 2 };
    const archived = await json<WorkProject>(
      await ownerApi('POST', `/projects/${project.id}/archive`, archiveBody, archiveKey),
      200,
    );
    expect(archived).toMatchObject({ id: project.id, state: 'archived', version: 3 });
    expect(
      await json<WorkProject>(
        await ownerApi('POST', `/projects/${project.id}/archive`, archiveBody, archiveKey),
        200,
      ),
    ).toMatchObject({ id: project.id, state: 'archived', version: 3 });
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 3 }, archiveKey),
      'conflict',
    );

    // Archived projects reject edits and reopening; restore returns to Accepted, not active.
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 3,
        changes: { name: 'Archived edit' },
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/reopen`, { expectedVersion: 3, reason: 'Too early' }),
      'conflict',
    );
    const restoreKey = Bun.randomUUIDv7();
    const restoreBody = { expectedVersion: 3 };
    const restored = await json<WorkProject>(
      await ownerApi('POST', `/projects/${project.id}/restore`, restoreBody, restoreKey),
      200,
    );
    expect(restored).toMatchObject({ id: project.id, state: 'closed', version: 4 });
    expect(
      await json<WorkProject>(
        await ownerApi('POST', `/projects/${project.id}/restore`, restoreBody, restoreKey),
        200,
      ),
    ).toMatchObject({ id: project.id, state: 'closed', version: 4 });
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/restore`, { expectedVersion: 4 }, restoreKey),
      'conflict',
    );

    // Restored Accepted is read-only; reopening needs lead or admin plus a reason and preserves history.
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 4,
        changes: { name: 'Restored edit' },
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/projects/${project.id}/reopen`, { expectedVersion: 4, reason: 'Member try' }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/reopen`, { expectedVersion: 4, reason: '   ' }),
      'invalid_request',
    );
    const reopenKey = Bun.randomUUIDv7();
    const reopenBody = { expectedVersion: 4, reason: 'Post-acceptance defect' };
    const reopened = await json<WorkProject>(
      await adminApi('POST', `/projects/${project.id}/reopen`, reopenBody, reopenKey),
      200,
    );
    expect(reopened).toMatchObject({ id: project.id, state: 'active', version: 5 });
    expect(
      await json<WorkProject>(
        await adminApi('POST', `/projects/${project.id}/reopen`, reopenBody, reopenKey),
        200,
      ),
    ).toMatchObject({ id: project.id, state: 'active', version: 5 });
    await expectErrorEnvelope(
      await adminApi(
        'POST',
        `/projects/${project.id}/reopen`,
        { expectedVersion: 5, reason: 'Different reason' },
        reopenKey,
      ),
      'conflict',
    );

    // Retrying the original operation after reopening returns its receipt without re-archiving.
    expect(await json<WorkProject>(
      await ownerApi('POST', `/projects/${project.id}/archive`, archiveBody, archiveKey),
      200,
    )).toEqual(archived);

    const handovers = await json<{ data: Array<{ status: string }>; nextCursor: string | null }>(
      await ownerApi('GET', `/projects/${project.id}/handovers`),
      200,
    );
    expect(handovers.data).toHaveLength(1);
    expect(handovers.data[0]?.status).toBe('accepted');

    // Reopened projects are editable again and still cannot skip acceptance before archiving.
    await expectErrorEnvelope(
      await adminApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 5 }),
      'conflict',
    );
    const renamed = await json<WorkProject>(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 5,
        changes: { name: 'Reopened Project' },
      }),
      200,
    );
    expect(renamed).toMatchObject({ name: 'Reopened Project', state: 'active', version: 6 });
  });
});
