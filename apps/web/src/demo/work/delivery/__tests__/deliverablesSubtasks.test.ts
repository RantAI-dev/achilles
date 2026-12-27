import { describe, expect, test } from 'bun:test';
import {
  actorFor,
  createHarness,
  errorOf,
  json,
  seedProject,
  type Actor,
  type Harness,
} from './harness';

async function createWorkItem(
  h: Harness,
  api: Actor,
  lead: Actor,
  projectId: string | null,
  title = 'Deliverable',
): Promise<{ id: string; key: string }> {
  const created = await json<{ id: string }>(
    await h.call(api, 'POST', '/v1/work-requests', {
      title,
      description: 'Deliver',
      projectId,
      destinationTeamId: null,
      priority: 'medium',
      sourceKind: null,
      sourceId: null,
    }),
    201,
  );
  const accepted = await json<{ resultItemId: string; resultItemKey: string }>(
    await h.call(lead, 'POST', `/v1/work-requests/${created.id}/decide`, {
      expectedVersion: 1,
      decision: 'accept',
      assigneeId: api.userId,
      projectId,
      destinationTeamId: null,
      priority: null,
      reason: null,
      duplicateOfId: null,
    }),
    200,
  );
  return { id: accepted.resultItemId, key: accepted.resultItemKey };
}

describe('work delivery demo: deliverables count ignores finished stories with open subtasks', () => {
  test('reopening or adding an open subtask drops deliverableDone and blocks handover without mutating story status', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');
    const project = seedProject(h, { key: 'SUB', leadId: owner.userId, visibility: 'company' });

    const story = await createWorkItem(h, member, owner, project.id, 'Checkout story');
    const subtask = await createWorkItem(h, member, owner, project.id, 'Handle tax edge case');
    h.state().items.get(subtask.id)!.parentId = story.id;
    h.state().items.get(story.id)!.category = 'done';
    h.state().items.get(subtask.id)!.category = 'done';

    const doneControls = await json<{ deliverableTotal: number; deliverableDone: number; health: string }>(
      await h.call(owner, 'GET', `/v1/projects/${project.id}/controls`),
      200,
    );
    expect(doneControls).toMatchObject({ deliverableTotal: 1, deliverableDone: 1, health: 'complete' });

    // Reopen the subtask while keeping the parent story in done.
    h.state().items.get(subtask.id)!.category = 'in_progress';

    const reopenedControls = await json<{ deliverableTotal: number; deliverableDone: number; health: string }>(
      await h.call(owner, 'GET', `/v1/projects/${project.id}/controls`),
      200,
    );
    expect(reopenedControls.deliverableTotal).toBe(1);
    expect(reopenedControls.deliverableDone).toBe(0);
    expect(reopenedControls.health).not.toBe('complete');
    // Story status is never silently changed.
    expect(h.state().items.get(story.id)!.category).toBe('done');

    const handoverBody = {
      recipientId: member.userId,
      summary: 'Ready for handover',
      proof: 'Verified',
      riskAcceptanceNote: null,
      reviewOn: null,
    };
    expect(
      (await errorOf(await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, handoverBody), 409)).code,
    ).toBe('conflict');

    // Declined or archived subtasks no longer block; adding a fresh open subtask blocks again.
    h.state().items.get(subtask.id)!.category = 'declined';
    const declinedControls = await json<{ deliverableTotal: number; deliverableDone: number }>(
      await h.call(owner, 'GET', `/v1/projects/${project.id}/controls`),
      200,
    );
    expect(declinedControls).toMatchObject({ deliverableTotal: 1, deliverableDone: 1 });

    const addedSubtask = await createWorkItem(h, member, owner, project.id, 'Late QA fix');
    h.state().items.get(addedSubtask.id)!.parentId = story.id;
    const addedControls = await json<{ deliverableTotal: number; deliverableDone: number }>(
      await h.call(owner, 'GET', `/v1/projects/${project.id}/controls`),
      200,
    );
    expect(addedControls).toMatchObject({ deliverableTotal: 1, deliverableDone: 0 });
    expect(
      (await errorOf(await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, handoverBody), 409)).code,
    ).toBe('conflict');

    h.state().items.get(addedSubtask.id)!.isArchived = true;
    const handover = await json<{ id: string; status: string }>(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, handoverBody),
      201,
    );
    expect(handover.status).toBe('pending');
  });
});
