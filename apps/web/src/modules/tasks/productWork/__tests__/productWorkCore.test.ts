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

describe('membership dedup and additive reasons', () => {
  test('unions direct, feature and project all/selected by task ID without duplicates', () => {
    const state = makeState();
    const teams = makeTeams();
    const t1 = task({ id: 't1', projectId: 'Q4L' });
    const t2 = task({ id: 't2', projectId: 'Q4L' });
    const t3 = task({ id: 't3', projectId: 'ENT' });
    const t4 = task({ id: 't4' });
    const t5Hidden = task({ id: 't5', projectId: 'Q4L' });
    const duplicate = task({ id: 't2', projectId: 'Q4L' });
    const rows = productWorkRows(
      state,
      teams,
      KEY,
      [t1, t2, t3, t4, t5Hidden, duplicate, t2],
      [p1, p2]
    );
    expect(rows.map((row) => row.task.id)).toEqual(['t2', 't3', 't4']);
    const t2Row = rows.find((row) => row.task.id === 't2')!;
    expect(t2Row.reasons.direct).toBe(true);
    expect(t2Row.reasons.projectIds).toEqual(['Q4L']);
    const t3Row = rows.find((row) => row.task.id === 't3')!;
    expect(t3Row.reasons.featureIds).toEqual(['ach-task']);
    expect(t3Row.reasons.projectIds).toEqual(['ENT']);
    const t4Row = rows.find((row) => row.task.id === 't4')!;
    expect(t4Row.reasons).toMatchObject({ direct: false, featureIds: ['ach-task'] });
    expect(reasonsForTask(state, teams, KEY, t1)).toEqual({
      direct: false,
      featureIds: [],
      projectIds: [],
    });
  });

  test('all project scope includes new work, selected excludes unselected work', () => {
    const t1 = task({ id: 't1', projectId: 'Q4L' });
    const t2 = task({ id: 't2', projectId: 'Q4L' });
    const selected = makeState();
    const teams = makeTeams();
    expect(isTaskInContext(selected, teams, KEY, t1)).toBe(false);
    expect(isTaskInContext(selected, teams, KEY, t2)).toBe(true);
    const all = makeState({ projectScopes: { Q4L: { mode: 'all', itemIds: [] } } });
    expect(isTaskInContext(all, teams, KEY, t1)).toBe(true);
    const rows = productWorkRows(selected, teams, KEY, [t1, t2], [p1]);
    expect(rows.map((row) => row.task.id)).toEqual(['t2']);
  });

  test('removing one reason keeps the other reasons independent', () => {
    const state = makeState();
    const t2 = task({ id: 't2', projectId: 'Q4L' });
    const teams = makeTeams();
    expect(reasonsForTask(state, teams, KEY, t2)).toEqual({
      direct: true,
      featureIds: [],
      projectIds: ['Q4L'],
    });
    const withoutDirect = withoutDirectLink(state, 't2');
    expect(withoutDirect.directTaskIds).toEqual([]);
    expect(reasonsForTask(withoutDirect, teams, KEY, t2).projectIds).toEqual(['Q4L']);
    const withFeature = setFeatureLinks(withoutDirect, 't2', ['ach-task']);
    expect(reasonsForTask(withFeature, teams, KEY, t2)).toEqual({
      direct: false,
      featureIds: ['ach-task'],
      projectIds: ['Q4L'],
    });
    expect(withoutDirect.itemVersions.t2).toBe(1);
  });

  test('project context keys match task.projectId and invalid product keys return empty', () => {
    const state = makeState();
    const teams = makeTeams();
    const t3 = task({ id: 't3', projectId: 'ENT' });
    expect(isTaskInContext(state, teams, 'project:ENT', t3)).toBe(true);
    expect(isTaskInContext(state, teams, 'project:Q4L', t3)).toBe(false);
    expect(productWorkRows(state, teams, OTHER, [t3], [p2])).toEqual([]);
  });

  test('seed only links visible work passed to it', () => {
    const visible = task({ id: 'q4-1', projectId: 'Q4L', status: 'todo' });
    const seeded = createSeedProductState({
      viewerId: 'u1',
      context: { key: KEY, name: 'Achilles', canManage: true, archived: false },
      users: [user()],
      items: [visible],
      projects: [p1],
    });
    expect(Object.keys(seeded.featureLinks)).toEqual(['q4-1']);
    expect(seeded.opportunities[0].itemIds).toEqual(['q4-1']);
    expect(hasMembershipReasons(reasonsForTask(seeded, makeTeams(), KEY, visible))).toBe(true);
  });
});

describe('catalog filtering, cycle and depth rejection', () => {
  test('filters count only matching rows, keep parent context and hide retired by default', () => {
    const state = makeState();
    const byName = (id: string) => (id === 'u1' ? 'Alex Morgan' : 'Other');
    const result = filterCatalog(
      state,
      { query: 'task', areaId: '', stage: 'All', showRetired: false },
      byName
    );
    expect(result.matchCount).toBe(1);
    expect(result.rows.map((row) => row.feature.name)).toEqual(['Task management']);
    expect(result.rows[0].parent?.name).toBe('Work');
    const all = filterCatalog(
      state,
      { query: '', areaId: '', stage: 'All', showRetired: false },
      byName
    );
    expect(all.rows.some((row) => row.feature.name === 'Legacy billing')).toBe(false);
    const retired = filterCatalog(
      state,
      { query: '', areaId: '', stage: 'All', showRetired: true },
      byName
    );
    expect(retired.rows.some((row) => row.feature.name === 'Legacy billing')).toBe(true);
    const byArea = filterCatalog(
      state,
      { query: '', areaId: 'billing', stage: 'Planned', showRetired: false },
      byName
    );
    expect(byArea.areaMatches).toEqual({ billing: 1 });
    expect(byArea.rows.map((row) => row.feature.name)).toEqual(['Annual billing']);
  });

  test('rejects third level, cross-area parents, duplicate siblings and self/transitive cycles', () => {
    const state = makeState();
    expect(
      validateFeatureInput(state, {
        name: 'Too deep',
        summary: '',
        areaId: 'prod',
        parentId: 'ach-task',
        ownerId: 'u1',
        stage: 'Planned',
        dependsOn: [],
      })
    ).toMatch(/Subfeatures cannot have child/);
    expect(
      validateFeatureInput(state, {
        name: 'Wrong area',
        summary: '',
        areaId: 'billing',
        parentId: 'ach-work',
        ownerId: 'u1',
        stage: 'Planned',
        dependsOn: [],
      })
    ).toMatch(/same area/);
    expect(
      validateFeatureInput(state, {
        name: '  task management ',
        summary: '',
        areaId: 'prod',
        parentId: 'ach-work',
        ownerId: 'u1',
        stage: 'Planned',
        dependsOn: [],
      })
    ).toMatch(/different name/);
    expect(
      validateFeatureInput(
        state,
        {
          name: 'Task management',
          summary: '',
          areaId: 'prod',
          parentId: 'ach-work',
          ownerId: 'u1',
          stage: 'Live',
          dependsOn: ['ach-team'],
        },
        'ach-task'
      )
    ).toBeNull();
    expect(
      validateFeatureInput(state, {
        name: 'Self',
        summary: '',
        areaId: 'prod',
        ownerId: 'u1',
        stage: 'Planned',
        dependsOn: ['ach-task'],
      }, 'ach-task')
    ).toMatch(/cannot depend on itself/);
    expect(
      validateFeatureInput(
        state,
        {
          name: 'Task management',
          summary: '',
          areaId: 'prod',
          parentId: 'ach-work',
          ownerId: 'u1',
          stage: 'Live',
          dependsOn: ['ach-billing'],
        },
        'ach-task'
      )
    ).toMatch(/cycle/);
    // Moving a subfeature back to root is allowed.
    expect(
      validateFeatureInput(
        state,
        {
          name: 'Task management',
          summary: '',
          areaId: 'prod',
          parentId: '',
          ownerId: 'u1',
          stage: 'Live',
          dependsOn: ['ach-team'],
        },
        'ach-task'
      )
    ).toBeNull();
  });

  test('allows readable cross-product dependencies but rejects cycles across products', () => {
    const otherFeature = feature({
      id: 'token-auth',
      productKey: OTHER,
      areaId: 'platform',
      name: 'Developer sign-in',
      stage: 'Beta',
      dependsOn: ['ach-work'],
    });
    const input = {
      name: 'New capability',
      summary: '',
      areaId: 'billing',
      ownerId: 'u1',
      stage: 'Beta' as const,
      dependsOn: ['token-auth'],
    };
    expect(validateFeatureInput(makeState(), input, undefined, [otherFeature])).toBeNull();
    const cyclicOther = feature({
      id: 'token-auth',
      productKey: OTHER,
      areaId: 'platform',
      name: 'Developer sign-in',
      stage: 'Beta',
      dependsOn: ['ach-work'],
    });
    expect(
      validateFeatureInput(
        makeState(),
        {
          name: 'Work',
          summary: '',
          areaId: 'prod',
          ownerId: 'u1',
          stage: 'Live',
          dependsOn: ['token-auth'],
        },
        'ach-work',
        [cyclicOther]
      )
    ).toMatch(/cycle/);
  });

  test('retiring blocks active subfeatures, incoming dependencies, open work and planned releases', () => {
    const state = makeState();
    const team = state.features.find((entry) => entry.id === 'ach-team')!;
    const blocked = validateStageChange(state, team, 'Retired', {
      openWorkIds: [],
      plannedReleaseCount: 0,
    });
    expect(blocked).toMatch(/incoming dependencies/i);
    const deprecated = makeState({
      features: state.features.map((entry) =>
        entry.id === 'ach-task' ? { ...entry, stage: 'Deprecated' as const } : entry
      ),
    });
    const dep = deprecated.features.find((entry) => entry.id === 'ach-task')!;
    expect(
      validateStageChange(deprecated, dep, 'Retired', {
        openWorkIds: ['t4'],
        plannedReleaseCount: 0,
      })
    ).toMatch(/open work/i);
    expect(
      validateStageChange(state, makeState({ features: state.features.filter((f) => f.id !== 'ach-task') }).features.find((f) => f.id === 'ach-team')!, 'Retired', {
        openWorkIds: [],
        plannedReleaseCount: 2,
      })
    ).toMatch(/incoming|planned/i);
    const parentState = makeState({
      features: state.features
        .filter((f) => !['ach-task', 'ach-billing'].includes(f.id))
        .map((f) => (f.id === 'ach-work' ? { ...f, stage: 'Planned' as const } : f)),
    });
    const parent = parentState.features.find((f) => f.id === 'ach-work')!;
    expect(
      validateStageChange(parentState, parent, 'Retired', {
        openWorkIds: [],
        plannedReleaseCount: 0,
      })
    ).toMatch(/active subfeature/i);
  });
});

describe('store scoping and reset', () => {
  test('workspaces are scoped by persona and reset clears them', () => {
    const store = useProductWorkStore.getState();
    store.ensureAll(
      'viewer-a',
      makeTeams().contexts,
      [user()],
      [],
      []
    );
    expect(Object.keys(useProductWorkStore.getState().workspaces).every((key) => key.startsWith('viewer-a::'))).toBe(true);
    useProductWorkStore.getState().reset();
    expect(useProductWorkStore.getState().workspaces).toEqual({});
  });
});

