import { describe, expect, test } from 'bun:test';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import type { WorkTeams } from '../../workTeams/contract';
import {
  filterCatalog,
  validateFeatureInput,
  validateStageChange,
} from '../model/catalog';
import {
  hasMembershipReasons,
  isTaskInContext,
  productWorkRows,
  reasonsForTask,
  setFeatureLinks,
  withoutDirectLink,
} from '../model/membership';
import type {
  Feature,
  Opportunity,
  ProductKey,
  ProductWorkspaceState,
  Release,
} from '../model/types';
import { createSeedProductState } from '../model/seed';
import {
  confirmRelease,
  recordReleaseCorrection,
  releaseBlockers,
  reviewRelease,
  validateReleaseInput,
} from '../model/release';
import type { ReleaseVisibility } from '../model/release';
import {
  appendObservation,
  buildMetric,
  latestObservation,
  metricStatus,
  relativeProgress,
  validateMetricInput,
  validateObservationInput,
} from '../model/insights';
import { useProductWorkStore } from '../store';
import {
  KEY,
  OTHER,
  TODAY,
  feature,
  makeState,
  makeTeams,
  opportunity,
  p1,
  pArchived,
  p2,
  release,
  task,
  user,
} from './fixtures';

describe('release gating, confirmation and immutable snapshots', () => {
  const visibilityFor = (state: ProductWorkspaceState, items: TaskItem[], projects: TaskProject[]): ReleaseVisibility => ({
    items,
    projects,
    isMember: (itemId) => {
      const item = items.find((entry) => entry.id === itemId);
      return !!item && hasMembershipReasons(reasonsForTask(state, makeTeams(), KEY, item));
    },
  });

  test('plan validation rejects empty scope, duplicate names, epics, hidden work and archived projects', () => {
    const done = task({ id: 't2', projectId: 'Q4L', status: 'done', completed: true });
    const epic = task({ id: 'e1', projectId: 'Q4L', issueType: 'epic', status: 'done', completed: true });
    const archived = task({ id: 'a1', projectId: 'OLD', status: 'done', completed: true });
    const state = makeState({
      releases: [release({ id: 'r0', name: '1.0 · Shared inbox' })],
      directTaskIds: ['t2', 'a1'],
    });
    const items = [done, epic, archived];
    const projects = [p1, pArchived];
    const visibility = visibilityFor(state, items, projects);
    const base = { ownerId: 'u1', plannedDate: '2026-12-15', notes: '' };
    expect(validateReleaseInput(state, { ...base, name: '1.0 · shared inbox', itemIds: ['t2'] }, visibility)).toMatch(/different release name/);
    expect(validateReleaseInput(state, { ...base, name: '1.1', itemIds: [] }, visibility)).toMatch(/one or more/);
    expect(validateReleaseInput(state, { ...base, name: '1.1', itemIds: ['e1'] }, visibility)).toMatch(/Epics/);
    expect(validateReleaseInput(state, { ...base, name: '1.1', itemIds: ['missing'] }, visibility)).toMatch(/visible/);
    expect(validateReleaseInput(state, { ...base, name: '1.1', itemIds: ['a1'] }, visibility)).toMatch(/Archived project/);
    expect(
      validateReleaseInput(
        state,
        { ...base, name: '1.1', itemIds: ['t2'], featureFocusId: 'ach-task' },
        visibility
      )
    ).toMatch(/feature or its subfeatures/);
    expect(validateReleaseInput(state, { ...base, name: '1.1', itemIds: ['t2'] }, visibility)).toBeNull();
  });

  test('review blocks incomplete, hidden, out-of-scope, open child, subtask and dependency items', () => {
    const open = task({ id: 'open', projectId: 'Q4L' });
    const withSubtask = task({
      id: 'sub',
      projectId: 'Q4L',
      status: 'done',
      completed: true,
      subtasks: [{ id: 's1', title: 'Open step', done: false }],
    });
    const parent = task({ id: 'parent', projectId: 'Q4L', status: 'done', completed: true });
    const child = task({ id: 'child', projectId: 'Q4L', epicId: 'parent' });
    const depOpen = task({ id: 'dep', key: 'Q4L-1', projectId: 'Q4L' });
    const waiting = task({
      id: 'waiting',
      projectId: 'Q4L',
      status: 'done',
      completed: true,
      blockedByKey: 'Q4L-1',
    });
    const done = task({ id: 't2', projectId: 'Q4L', status: 'done', completed: true });
    const state = makeState({
      directTaskIds: ['t2', 'sub', 'parent', 'waiting'],
      projectScopes: { Q4L: { mode: 'all', itemIds: [] } },
      releases: [
        release({
          id: 'r1',
          itemIds: ['open', 'hidden', 'sub', 'parent', 'child', 'waiting', 't2', 't2'],
        }),
      ],
    });
    const items = [open, withSubtask, parent, child, depOpen, waiting, done];
    const blockers = releaseBlockers(state, state.releases[0], visibilityFor(state, items, [p1]));
    const byReason = (id: string) =>
      blockers.filter((blocker) => blocker.itemId === id).map((blocker) => blocker.reason);
    expect(byReason('open')).toContain('Work is not done.');
    expect(byReason('hidden')).toEqual(['No longer visible or access was removed.']);
    expect(blockers.find((blocker) => blocker.itemId === 'hidden')?.visible).toBe(false);
    expect(byReason('sub')).toContain('1 open subtask(s) remain.');
    expect(byReason('parent')).toContain('1 child work item(s) are open.');
    const nested = items.map((row) => row.id === 'child'
      ? { ...row, epicId: undefined, parentId: 'parent' } : row);
    expect(releaseBlockers(state, state.releases[0], visibilityFor(state, nested, [p1]))
      .some((row) => row.itemId === 'parent' && row.reason.includes('child work'))).toBe(true);
    expect(byReason('waiting')).toContain('Waiting for Q4L-1.');
    expect(byReason('t2')).toEqual([]);
  });

  test('confirm requires review token, rejects stale/partial scope and leaves no partial write', () => {
    const done = task({ id: 't2', projectId: 'Q4L', status: 'done', completed: true });
    const opp = opportunity({ id: 'o1', itemIds: ['t2'] });
    const state = makeState({
      opportunities: [opp],
      releases: [release({ id: 'r1', itemIds: ['t2'] })],
    });
    const visibility = visibilityFor(state, [done], [p1]);
    const review = reviewRelease(state, 'r1', visibility)!;
    const missing = confirmRelease(state, 'r1', { ...visibility, actorId: 'u1', now: 'now' });
    expect(missing.ok).toBe(false);
    const stale = confirmRelease(state, 'r1', {
      ...visibility,
      actorId: 'u1',
      now: 'now',
      token: 'wrong',
    });
    expect(stale.ok).toBe(false);
    expect(stale.state.releases[0].status).toBe('Planned');
    const success = confirmRelease(state, 'r1', {
      ...visibility,
      actorId: 'u1',
      now: 'now',
      token: review.token,
    });
    expect(success.ok).toBe(true);
    expect(success.state.releases[0].status).toBe('Released');
    expect(success.state.opportunities[0].resolvedReleaseId).toBe('r1');
    // Retrying the same confirmed version returns the identical snapshot even without a token.
    const retry = confirmRelease(success.state, 'r1', {
      ...visibility,
      actorId: 'u1',
      now: 'later',
    });
    expect(retry.ok).toBe(true);
    expect(retry.snapshot).toBe(success.snapshot);
    // Empty scope is rejected before becoming a snapshot.
    const empty = makeState({ releases: [release({ id: 'empty', itemIds: [] })] });
    expect(confirmRelease(empty, 'empty', { ...visibility, actorId: 'u1', now: 'now', token: 'x' }).ok).toBe(false);
  });

  test('review token becomes stale when scope, item version or related feedback changes', () => {
    const done = task({ id: 't2', projectId: 'Q4L', status: 'done', completed: true });
    const opp = opportunity({ id: 'o1', itemIds: ['t2'] });
    const state = makeState({
      opportunities: [opp],
      releases: [release({ id: 'r1', itemIds: ['t2'] })],
    });
    const visibility = visibilityFor(state, [done], [p1]);
    const token = reviewRelease(state, 'r1', visibility)!.token;
    const editedRelease: ProductWorkspaceState = {
      ...state,
      releases: [{ ...state.releases[0], name: '1.1 renamed', version: 2 }],
    };
    expect(
      confirmRelease(editedRelease, 'r1', {
        ...visibility,
        actorId: 'u1',
        now: 'now',
        token,
      }).ok
    ).toBe(false);
    const editedFeedback: ProductWorkspaceState = {
      ...state,
      opportunities: [{ ...opp, priority: 'Urgent' }],
    };
    expect(
      confirmRelease(editedFeedback, 'r1', {
        ...visibility,
        actorId: 'u1',
        now: 'now',
        token,
      }).ok
    ).toBe(false);
  });

  test('partial releases keep feedback in delivery until the same product covers every required item', () => {
    const t1 = task({ id: 't9', key: 'Q4L-9', projectId: 'Q4L', status: 'done', completed: true });
    const t2 = task({ id: 't10', key: 'Q4L-10', projectId: 'Q4L', status: 'done', completed: true });
    const opp = opportunity({ id: 'o1', itemIds: ['t9', 't10'] });
    let state = makeState({
      directTaskIds: ['t9', 't10'],
      projectScopes: { Q4L: { mode: 'all', itemIds: [] } },
      opportunities: [opp],
      releases: [
        release({ id: 'r1', name: '1.8', itemIds: ['t9'] }),
        release({ id: 'r2', name: '1.9', itemIds: ['t10'] }),
      ],
    });
    const visibility = visibilityFor(state, [t1, t2], [p1]);
    const first = reviewRelease(state, 'r1', visibility)!;
    const firstConfirm = confirmRelease(state, 'r1', {
      ...visibility,
      actorId: 'u1',
      now: 't1',
      token: first.token,
    });
    expect(firstConfirm.ok).toBe(true);
    state = firstConfirm.state;
    expect(state.opportunities[0].resolvedReleaseId).toBeUndefined();
    expect(state.opportunities[0].resolvedReleaseId).not.toBe('r1');
    expect(state.releases.find((entry) => entry.id === 'r1')!.snapshot?.itemIds).toEqual(['t9']);
    const second = reviewRelease(state, 'r2', visibility)!;
    const secondConfirm = confirmRelease(state, 'r2', {
      ...visibility,
      actorId: 'u1',
      now: 't2',
      token: second.token,
    });
    expect(secondConfirm.ok).toBe(true);
    expect(secondConfirm.state.opportunities[0].resolvedReleaseId).toBe('r2');
    expect(secondConfirm.state.releases.find((entry) => entry.id === 'r1')!.snapshot?.itemIds).toEqual(['t9']);
    expect(secondConfirm.state.releases.find((entry) => entry.id === 'r2')!.snapshot?.feedback).toEqual([
      { id: 'o1', title: 'Feedback o1' },
    ]);
  });

  test('snapshot is frozen, keeps historical names and survives later edits and corrections', () => {
    const done = task({ id: 't2', projectId: 'Q4L', status: 'done', completed: true });
    const state = makeState({
      featureLinks: { t2: ['ach-task'] },
      opportunities: [opportunity({ id: 'o1', itemIds: ['t2'] })],
      releases: [release({ id: 'r1', itemIds: ['t2'] })],
    });
    const visibility = visibilityFor(state, [done], [p1]);
    const token = reviewRelease(state, 'r1', visibility)!.token;
    const confirmed = confirmRelease(state, 'r1', {
      ...visibility,
      actorId: 'u1',
      now: 'confirmed-at',
      token,
    });
    expect(confirmed.ok).toBe(true);
    const snapshot = confirmed.snapshot!;
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.items)).toBe(true);
    expect(snapshot.features[0]).toEqual({ id: 'ach-task', name: 'Task management' });
    expect(snapshot.items[0].title).toBe('Task t2');
    expect(snapshot.releasedAt).toBe('confirmed-at');
    const before = JSON.stringify(snapshot);
    // Renaming a feature, changing links and appending a correction later must not rewrite history.
    const renamed = {
      ...confirmed.state,
      features: confirmed.state.features.map((entry) =>
        entry.id === 'ach-task' ? { ...entry, name: 'Renamed feature' } : entry
      ),
    };
    const corrected = recordReleaseCorrection(renamed, 'r1', 'Clarify release notes.', 'u1', 'later');
    expect(corrected.error).toBeUndefined();
    expect(JSON.stringify(corrected.state.releases[0].snapshot)).toBe(before);
    expect(corrected.state.releases[0].snapshot?.features[0].name).toBe('Task management');
    expect(corrected.state.releases[0].corrections).toHaveLength(1);
    expect(corrected.state.releases[0].history.length).toBeGreaterThan(1);
  });
});

describe('insights validation and follow-up keys', () => {
  test('validates percentages, baseline equals target direction and relative progress', () => {
    const state = makeState();
    expect(
      validateMetricInput(state, {
        name: 'Bad percent',
        unit: '%',
        direction: 'increase',
        baseline: 0,
        target: 120,
        featureId: 'ach-task',
        ownerId: 'u1',
        reviewDate: TODAY,
        sourceKind: 'manual',
      })
    ).toMatch(/up to 100/);
    expect(
      validateMetricInput(state, {
        name: 'Equal baseline',
        unit: 'days',
        baseline: 10,
        target: 10,
        featureId: 'ach-task',
        ownerId: 'u1',
        reviewDate: TODAY,
        sourceKind: 'manual',
      })
    ).toMatch(/direction/);
    const metric = buildMetric(state, {
      name: 'Conversion',
      unit: '%',
      direction: 'increase',
      baseline: 8,
      target: 12,
      featureId: 'ach-task',
      ownerId: 'u1',
      reviewDate: TODAY,
      sourceKind: 'manual',
    });
    expect(relativeProgress(metric, 10)).toBe(50);
    const lower = buildMetric(state, {
      name: 'Process time',
      unit: 'days',
      direction: 'decrease',
      baseline: 12,
      target: 6,
      projectId: 'Q4L',
      ownerId: 'u1',
      reviewDate: TODAY,
      sourceKind: 'manual',
    });
    expect(relativeProgress(lower, 8)).toBeCloseTo(66.666, 2);
    const absolute = buildMetric(state, {
      name: 'Absolute',
      unit: 'days',
      direction: 'increase',
      baseline: 5,
      target: 5,
      featureId: 'ach-task',
      ownerId: 'u1',
      reviewDate: TODAY,
      sourceKind: 'manual',
    });
    expect(relativeProgress(absolute, 5)).toBeNull();
    expect(validateObservationInput(lower, { value: -1, period: TODAY, source: 'Base', learning: '' })).toMatch(/Negative/);
  });

  test('latest observations distinguish zero from missing and corrections append without erasing history', () => {
    const state = makeState();
    const metric = buildMetric(state, {
      name: 'Revenue',
      unit: 'IDR',
      direction: 'increase',
      baseline: 10,
      target: 20,
      projectId: 'Q4L',
      ownerId: 'u1',
      reviewDate: TODAY,
      sourceKind: 'manual',
    });
    expect(latestObservation(metric)).toBeUndefined();
    const first = appendObservation(
      metric,
      { value: 0, period: '2026-12-01', source: 'Base', learning: 'Zero measured' },
      'u1',
      '2026-12-01T10:00:00.000Z'
    );
    expect(first.metric.observations).toHaveLength(1);
    expect(latestObservation(first.metric)?.value).toBe(0);
    const correction = appendObservation(
      first.metric,
      {
        value: 15,
        period: '2026-12-01',
        source: 'Base',
        learning: 'Corrected',
        supersedesId: first.observation.id,
      },
      'u1',
      '2026-12-02T10:00:00.000Z'
    );
    expect(correction.metric.observations).toHaveLength(2);
    expect(correction.metric.observations[0].value).toBe(0);
    expect(latestObservation(correction.metric)?.value).toBe(15);
    expect(metricStatus({ ...correction.metric, target: 15 }, '2026-12-03')).toBe('Met');
    expect(metricStatus(correction.metric, '2026-12-03')).toBe('Missed');
  });
});

