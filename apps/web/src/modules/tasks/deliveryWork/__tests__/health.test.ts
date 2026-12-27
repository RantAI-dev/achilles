import { describe, expect, it } from 'bun:test';
import {
  computeDeliveryRisks,
  computeProgress,
  computeProjectHealth,
  computeReadiness,
  computeTeamProgress,
} from '../health';
import { handoverBlockers } from '../lifecycle';
import { makeDelivery, makeItem, makeProject, makeTeam } from './fixtures';

describe('project health precedence', () => {
  it('orders Archived, Accepted, At risk, Planning, Complete/Ready to launch, On track', () => {
    const project = makeProject();
    const delivery = makeDelivery();

    const empty = computeProjectHealth(project, [], delivery);
    expect(empty.health).toBe('Planning');
    expect(empty.progress).toEqual({ done: 0, total: 0, pct: 0 });

    const openTask = makeItem({ id: 't1', status: 'in_progress', dueDate: '2026-12-20' });
    // Target is Dec 15; Dec 20 is after target, so this is At risk.
    expect(computeProjectHealth(project, [openTask], delivery).health).toBe('At risk');

    const onTrackItem = makeItem({ id: 't2', status: 'in_progress', dueDate: '2026-12-12' });
    expect(computeProjectHealth(project, [onTrackItem], delivery).health).toBe('On track');

    const doneItem = makeItem({ id: 't3', status: 'done', completed: true, dueDate: '2026-12-12' });
    expect(computeProjectHealth(project, [doneItem], delivery).health).toBe('Complete');
    expect(computeProjectHealth(project, [doneItem], delivery, { linkedProducts: ['product:p'] }).health).toBe(
      'Ready to launch'
    );

    const planningWithRisk = computeProjectHealth(
      project,
      [],
      makeDelivery({ risks: [highRisk()] })
    );
    expect(planningWithRisk.health).toBe('At risk');

    const accepted = computeProjectHealth(
      project,
      [openTask],
      makeDelivery({ status: 'accepted' })
    );
    expect(accepted.health).toBe('Accepted');

    const archivedProject = makeProject({ status: 'archived' });
    expect(
      computeProjectHealth(archivedProject, [openTask], makeDelivery({ status: 'accepted' })).health
    ).toBe('Archived');
    expect(
      computeProjectHealth(project, [doneItem], makeDelivery({ status: 'archived' })).health
    ).toBe('Archived');

    const acceptedDone = computeProjectHealth(
      project,
      [doneItem],
      makeDelivery({ status: 'accepted' })
    );
    expect(acceptedDone.health).toBe('Accepted');
  });

  it('counts only deliverables once and excludes epics and subtasks from the denominator', () => {
    const items = [
      makeItem({ id: 'epic', issueType: 'epic', key: 'PRJ-100', status: 'in_progress' }),
      makeItem({ id: 'd1', key: 'PRJ-1', status: 'done', completed: true, epicId: 'epic' }),
      makeItem({ id: 'd2', key: 'PRJ-2', status: 'in_progress', epicId: 'epic' }),
      makeItem({ id: 'd3', key: 'PRJ-3', status: 'todo', epicId: 'epic' }),
      makeItem({ id: 'sub1', key: 'PRJ-4', status: 'todo', parentId: 'd2' }),
      makeItem({ id: 'sub2', key: 'PRJ-5', status: 'done', completed: true, parentId: 'd2' }),
      makeItem({ id: 'declined', key: 'PRJ-6', status: 'declined' }),
    ];
    // Duplicate rows with the same id are deduplicated.
    const progress = computeProgress([...items, items[2]], 'p1');
    expect(progress).toEqual({ done: 1, total: 3, pct: 33 });
  });

  it('reports specific risk causes: overdue, blocker, target, publish, parent, dependency order, milestone', () => {
    const project = makeProject();
    const base = makeDelivery({ targetDate: '2026-12-15' });
    const prereq = makeItem({ id: 'pre', key: 'PRJ-10', status: 'todo', dueDate: '2026-12-18' });
    const consumer = makeItem({
      id: 'con',
      key: 'PRJ-11',
      status: 'todo',
      dueDate: '2026-12-12',
      parentId: 'parent',
      publishDate: '2026-12-11',
    });
    const parent = makeItem({
      id: 'parent',
      issueType: 'epic',
      key: 'PRJ-12',
      status: 'in_progress',
      dueDate: '2026-12-10',
    });
    const delivery = makeDelivery({
      targetDate: '2026-12-15',
      dependencies: { con: ['pre'] },
      milestones: [
        { id: 'm1', title: 'Review', date: '2026-12-20', done: false, required: true },
      ],
    });
    const causes = computeDeliveryRisks(project, [prereq, consumer, parent], delivery, '2026-12-14');
    const kinds = new Set(causes.map((cause) => cause.kind));
    expect(kinds.has('blocker')).toBe(true);
    expect(kinds.has('target')).toBe(true);
    expect(kinds.has('publish')).toBe(true);
    expect(kinds.has('parent_due')).toBe(true);
    expect(kinds.has('dependency_order')).toBe(true);
    expect(kinds.has('milestone')).toBe(true);
    expect(kinds.has('overdue')).toBe(true);
    expect(base.targetDate).toBe('2026-12-15');
  });

  it('keeps Q4L-209 at risk after its due date moves past the Dec 15 target', () => {
    const project = makeProject({ id: 'q4l', key: 'Q4L', name: 'Q4 Launch' });
    const delivery = makeDelivery({ targetDate: '2026-12-15' }, project);
    const moved = makeItem({
      id: 'q4l-209',
      projectId: 'q4l',
      key: 'Q4L-209',
      title: 'Publish annual pricing page',
      status: 'todo',
      dueDate: '2026-12-18',
      teamId: 'marketing',
    });
    const result = computeProjectHealth(project, [moved], delivery, { today: '2026-12-16' });
    expect(result.health).toBe('At risk');
    expect(result.visibleCauses.some((cause) => cause.kind === 'target')).toBe(true);
  });

  it('computes team progress including subtasks under another team deliverable', () => {
    const delivery = makeDelivery();
    const orgTeams = [
      makeTeam({ id: 'eng', name: 'Engineering' }),
      makeTeam({ id: 'mkt', name: 'Marketing' }),
    ];
    const items = [
      makeItem({ id: 'e1', key: 'PRJ-1', teamId: 'eng', status: 'done', completed: true, dueDate: '2026-12-10' }),
      makeItem({ id: 'e2', key: 'PRJ-2', teamId: 'eng', status: 'done', completed: true, dueDate: '2026-12-10' }),
      makeItem({ id: 'e3', key: 'PRJ-3', teamId: 'eng', status: 'done', completed: true, dueDate: '2026-12-10' }),
      makeItem({ id: 'child', key: 'PRJ-5', teamId: 'mkt', parentId: 'e1', status: 'in_progress', dueDate: '2026-12-12' }),
    ];
    const rows = computeTeamProgress(items, 'p1', delivery, orgTeams);
    const eng = rows.find((row) => row.label === 'Engineering');
    expect(eng?.done).toBe(3);
    // Three own deliverables plus the child assigned to another team counts under Engineering.
    expect(eng?.total).toBe(4);
    const mkt = rows.find((row) => row.label === 'Marketing');
    expect(mkt).toBeUndefined();
  });

  it('gates readiness on waiting prerequisites, open subtasks and restricted dependencies', () => {
    const delivery = makeDelivery({ dependencies: { item: ['pre'] } });
    const pre = makeItem({ id: 'pre', key: 'PRJ-1', status: 'todo' });
    const item = makeItem({ id: 'item', key: 'PRJ-2', status: 'in_progress' });
    const child = makeItem({ id: 'child', key: 'PRJ-3', parentId: 'item', status: 'todo' });
    expect(computeReadiness(item, [pre, item, child], delivery, 'p1').ready).toBe(false);
    expect(computeReadiness(item, [pre, item, child], delivery, 'p1').reasons.join(' ')).toContain(
      'Waiting on'
    );
    const donePre = { ...pre, status: 'done' as const, completed: true };
    const doneChild = { ...child, status: 'done' as const, completed: true };
    expect(computeReadiness(item, [donePre, item, doneChild], delivery, 'p1').ready).toBe(true);
    const hidden = makeItem({ id: 'item', blockedByKey: 'HIDDEN-1' });
    const restricted = computeReadiness(hidden, [hidden], delivery, 'p1');
    expect(restricted.ready).toBe(false);
    expect(restricted.reasons).toEqual(['Waiting on a restricted dependency']);
  });

  it('does not count a done story with an open subtask as done in progress, health, or handover', () => {
    const project = makeProject();
    const delivery = makeDelivery();
    const story = makeItem({ id: 'story-1', key: 'PRJ-1', status: 'done', completed: true });
    const openSub = makeItem({ id: 'sub-1', key: 'PRJ-2', parentId: 'story-1', status: 'in_progress' });
    const declinedSub = makeItem({ id: 'sub-2', key: 'PRJ-3', parentId: 'story-1', status: 'declined' });

    expect(computeProgress([story, openSub, declinedSub], 'p1', delivery)).toEqual({ done: 0, total: 1, pct: 0 });
    expect(computeProjectHealth(project, [story, openSub], delivery).health).toBe('On track');
    const blockers = handoverBlockers({
      projectId: 'p1',
      allItems: [story, openSub],
      delivery,
      hasLinkedProducts: false,
    });
    expect(blockers.some((b) => b.includes('PRJ-1'))).toBe(true);

    // Declined or archived children do not block completion once open subtasks are done.
    const doneSub = { ...openSub, status: 'done' as const, completed: true };
    expect(computeProgress([story, doneSub, declinedSub], 'p1', delivery)).toEqual({ done: 1, total: 1, pct: 100 });
    expect(computeProjectHealth(project, [story, doneSub, declinedSub], delivery).health).toBe('Complete');
    expect(
      handoverBlockers({
        projectId: 'p1',
        allItems: [story, doneSub, declinedSub],
        delivery,
        hasLinkedProducts: false,
      }),
    ).toEqual([]);
  });
});

function highRisk() {
  return {
    id: 'r1',
    title: 'Vendor delay',
    ownerId: 'lead',
    severity: 'High' as const,
    mitigation: 'Escalate',
    targetDate: '2026-12-12',
    resolved: false,
    resolutionNote: '',
    createdBy: 'lead',
    createdAt: '2026-12-10T00:00:00.000Z',
  };
}
