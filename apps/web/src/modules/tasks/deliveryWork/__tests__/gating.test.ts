import { describe, expect, it } from 'bun:test';
import { applyApprovalAction } from '../approvals';
import {
  acceptHandover,
  archiveDelivery,
  handoverBlockers,
  reopenDelivery,
  restoreDelivery,
  returnHandover,
  submitHandover,
} from '../lifecycle';
import { recordOutcome } from '../controls';
import { buildTemplatePlan } from '../templates';
import { makeDelivery, makeItem, makeProject, makeUser } from './fixtures';

const users = [
  makeUser({ id: 'lead', name: 'Lead' }),
  makeUser({ id: 'receiver', name: 'Receiver' }),
  makeUser({ id: 'member', name: 'Member' }),
  makeUser({ id: 'guest', name: 'Guest', orgRole: 'guest' }),
];

describe('approval and handover gating', () => {
  it('runs request changes, resubmit with a new version, approve, reject and revise scope', () => {
    const task = makeItem({
      id: 'approval',
      key: 'PRJ-20',
      title: 'Approve budget',
      status: 'in_review',
      labels: ['approval'],
    });
    const base = makeDelivery({
      approvals: {
        approval: { status: 'pending', version: 1, reason: '', revisionNote: '', history: [] },
      },
    });

    const missingNote = applyApprovalAction(base, task, {
      type: 'request_changes',
      actorId: 'lead',
      version: 1,
      note: '  ',
    });
    expect(missingNote.ok).toBe(false);
    if (!missingNote.ok) expect(missingNote.error).toContain('Enter a reason');

    const changes = applyApprovalAction(base, task, {
      type: 'request_changes',
      actorId: 'lead',
      version: 1,
      note: 'Use the approved price',
      now: '2026-12-10T10:00:00.000Z',
    });
    expect(changes.ok).toBe(true);
    if (!changes.ok) return;
    expect(changes.value.taskStatus).toBe('in_progress');
    const changed = changes.value.delivery;
    expect(changed.approvals.approval.status).toBe('changes_requested');

    const earlyApprove = applyApprovalAction(changed, task, {
      type: 'approve',
      actorId: 'lead',
      version: 1,
    });
    expect(earlyApprove.ok).toBe(false);

    const resubmitted = applyApprovalAction(changed, task, {
      type: 'resubmit',
      actorId: 'lead',
      version: 1,
      note: 'Updated copy',
      now: '2026-12-10T11:00:00.000Z',
    });
    expect(resubmitted.ok).toBe(true);
    if (!resubmitted.ok) return;
    expect(resubmitted.value.delivery.approvals.approval.version).toBe(2);
    expect(resubmitted.value.delivery.approvals.approval.status).toBe('pending');
    expect(resubmitted.value.taskStatus).toBe('in_review');

    // A stale callback for version 1 is ignored and recorded in the audit history.
    const stale = applyApprovalAction(resubmitted.value.delivery, task, {
      type: 'approve',
      actorId: 'lead',
      version: 1,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.value.ignored).toBe(true);
      const history = stale.value.delivery.approvals.approval.history;
      expect(history.at(-1)?.ignored).toBe(true);
      expect(stale.value.delivery.approvals.approval.status).toBe('pending');
    }

    const approved = applyApprovalAction(resubmitted.value.delivery, task, {
      type: 'approve',
      actorId: 'lead',
      version: 2,
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.value.delivery.approvals.approval.status).toBe('approved');
    expect(approved.value.taskStatus).toBe('done');

    const rejected = applyApprovalAction(resubmitted.value.delivery, task, {
      type: 'reject',
      actorId: 'lead',
      version: 2,
      note: 'Wrong scope',
    });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.value.delivery.approvals.approval.status).toBe('rejected');
    expect(rejected.value.taskStatus).toBe('in_progress');
    expect(
      applyApprovalAction(rejected.value.delivery, task, {
        type: 'approve',
        actorId: 'lead',
        version: 2,
      }).ok
    ).toBe(false);
    const wrongRole = applyApprovalAction(
      rejected.value.delivery,
      task,
      { type: 'revise_scope', actorId: 'member', version: 2, note: 'Reduce scope' },
      { canReviseScope: false }
    );
    expect(wrongRole.ok).toBe(false);
    const revised = applyApprovalAction(
      rejected.value.delivery,
      task,
      { type: 'revise_scope', actorId: 'lead', version: 2, note: 'Reduce scope' },
      { canReviseScope: true }
    );
    expect(revised.ok).toBe(true);
    if (!revised.ok) return;
    expect(revised.value.delivery.approvals.approval.status).toBe('pending');
    expect(revised.value.delivery.approvals.approval.version).toBe(3);
  });

  it('builds campaign templates with parallel Finance and Legal gates and guarded publication', () => {
    const plan = buildTemplatePlan('campaign', '2026-12-15', 'p1');
    const titles = plan.specs.map((spec) => spec.title);
    expect(titles).toEqual([
      'Campaign production',
      'Prepare campaign brief',
      'Design campaign artwork',
      'Approve campaign budget',
      'Approve invitation copy',
      'Publish campaign invitation',
    ]);
    expect(plan.specs.find((s) => s.title === 'Prepare campaign brief')?.dueDate).toBe('2026-12-10');
    expect(plan.specs.find((s) => s.title === 'Design campaign artwork')?.dueDate).toBe('2026-12-13');
    expect(plan.specs.find((s) => s.title === 'Publish campaign invitation')?.publishDate).toBe(
      '2026-12-15'
    );
    expect(plan.dependencies).toEqual({
      artwork: ['brief'],
      publish: ['artwork', 'budget', 'copy'],
    });
    expect(plan.approvalSpecIds.sort()).toEqual(['budget', 'copy']);
    expect(plan.dependencies.budget ?? []).toEqual([]);
    expect(plan.dependencies.copy ?? []).toEqual([]);
    expect(plan.outcome).toMatchObject({ label: 'Demo requests', target: 20, unit: 'count' });
  });

  it('blocks handover until deliverables, approvals and required milestones are complete', () => {
    const project = makeProject();
    const project2 = makeProject({ id: 'empty' });
    expect(
      handoverBlockers({
        projectId: project2.id,
        allItems: [],
        delivery: makeDelivery(),
        hasLinkedProducts: false,
      })
    ).toContain('Add at least one deliverable before handover.');

    const openItem = makeItem({ id: 'd1', status: 'in_progress' });
    const approval = makeItem({
      id: 'a1',
      key: 'PRJ-2',
      title: 'Approve copy',
      labels: ['approval'],
      status: 'in_review',
    });
    const delivery = makeDelivery({
      approvals: {
        a1: { status: 'changes_requested', version: 2, reason: 'Fix', revisionNote: '', history: [] },
      },
      milestones: [{ id: 'm1', title: 'Review', date: '2026-12-14', done: false, required: true }],
    });
    const blockers = handoverBlockers({
      projectId: project.id,
      allItems: [openItem, approval],
      delivery,
      hasLinkedProducts: false,
    });
    expect(blockers.some((b) => b.includes('still open'))).toBe(true);
    expect(blockers.some((b) => b.includes('Final approval decision'))).toBe(true);
    expect(blockers.some((b) => b.includes('required milestone'))).toBe(true);
  });

  it('validates handover submit, receiver accept/return, residual risk, release and archive/reopen', () => {
    const project = makeProject();
    const done = makeItem({ id: 'd1', status: 'done', completed: true });
    const approvedApproval = makeItem({
      id: 'a1',
      key: 'PRJ-2',
      title: 'Approve copy',
      labels: ['approval'],
      status: 'done',
      completed: true,
    });
    const base = makeDelivery({
      risks: [
        {
          id: 'r1',
          title: 'Residual',
          ownerId: 'lead',
          severity: 'Medium',
          mitigation: 'Monitor',
          targetDate: '2026-12-12',
          resolved: false,
          resolutionNote: '',
          createdBy: 'lead',
          createdAt: '2026-12-10T00:00:00.000Z',
        },
      ],
    });
    const barriers = handoverBlockers({
      projectId: project.id,
      allItems: [done, approvedApproval],
      delivery: base,
      hasLinkedProducts: true,
    });
    expect(barriers).toEqual([]);

    const missingAcceptance = submitHandover(base, barriers, {
      receiverId: 'receiver',
      packageSummary: 'Launch package',
      residualRiskAccepted: false,
      releaseConfirmed: true,
      actorId: 'lead',
      hasLinkedProducts: true,
      users,
    });
    expect(missingAcceptance.ok).toBe(false);

    const missingRelease = submitHandover(base, barriers, {
      receiverId: 'receiver',
      packageSummary: 'Launch package',
      residualRiskAccepted: true,
      releaseConfirmed: false,
      actorId: 'lead',
      hasLinkedProducts: true,
      users,
    });
    expect(missingRelease.ok).toBe(false);

    const submitted = submitHandover(base, barriers, {
      receiverId: 'receiver',
      packageSummary: 'Launch package',
      evidence: 'Sheet link',
      residualRiskAccepted: true,
      releaseConfirmed: true,
      actorId: 'lead',
      hasLinkedProducts: true,
      users,
      now: '2026-12-15T10:00:00.000Z',
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.value.handover.status).toBe('submitted');
    expect(submitted.value.status).toBe('active');
    expect(archiveDelivery(submitted.value, 'lead').ok).toBe(false);

    const wrongReceiverAccept = acceptHandover(submitted.value, 'lead');
    expect(wrongReceiverAccept.ok).toBe(false);
    const wrongReceiverReturn = returnHandover(submitted.value, 'lead', 'Nope');
    expect(wrongReceiverReturn.ok).toBe(false);

    const returned = returnHandover(submitted.value, 'receiver', 'Missing evidence', '2026-12-15T11:00:00.000Z');
    expect(returned.ok).toBe(true);
    if (!returned.ok) return;
    expect(returned.value.handover.status).toBe('returned');
    expect(returned.value.status).toBe('active');

    const accepted = acceptHandover(submitted.value, 'receiver', '2026-12-15T12:00:00.000Z');
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.value.status).toBe('accepted');
    expect(accepted.value.handover.status).toBe('accepted');

    expect(restoreDelivery(accepted.value, 'lead').ok).toBe(false);
    const archived = archiveDelivery(accepted.value, 'lead');
    expect(archived.ok).toBe(true);
    if (!archived.ok) return;
    expect(archived.value.status).toBe('archived');
    expect(reopenDelivery(archived.value, 'Try reopening archived', 'lead').ok).toBe(false);
    const restored = restoreDelivery(archived.value, 'lead');
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.value.status).toBe('accepted');

    const missingReason = reopenDelivery(restored.value, '  ', 'lead');
    expect(missingReason.ok).toBe(false);
    const reopened = reopenDelivery(restored.value, 'Customer found a defect', 'lead');
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.value.status).toBe('active');
    expect(reopened.value.milestones).toEqual(base.milestones);
    expect(reopened.value.handover.history.at(-1)).toMatchObject({
      action: 'reopened',
      note: 'Customer found a defect',
    });

    // Outcomes can still be recorded after acceptance.
    const acceptedWithOutcome = makeDelivery({
      status: 'accepted',
      outcome: {
        ...base.outcome,
        label: 'Demo requests',
        unit: 'count',
        baseline: 0,
        target: 20,
      },
    });
    const outcomeResult = recordOutcome(acceptedWithOutcome, {
      actual: '17',
      source: 'Base',
      learning: 'Repeat partner campaign',
      actorId: 'lead',
      now: '2027-01-10T08:00:00.000Z',
    });
    expect(outcomeResult.ok).toBe(true);
    if (outcomeResult.ok) {
      expect(outcomeResult.value.outcome.actual).toBe(17);
      expect(outcomeResult.value.outcome.observations).toHaveLength(1);
      expect(outcomeResult.value.status).toBe('accepted');
    }
  });
});
