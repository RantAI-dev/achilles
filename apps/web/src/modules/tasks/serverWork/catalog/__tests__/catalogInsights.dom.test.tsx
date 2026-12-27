import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccessProvider } from '../../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { API_ONLY } from '../../../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../../../demo/seedDataSource';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../../../store/calendarUiStore';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { ServerCatalog } from '../index';
import {
  CURRENT_USER,
  PRODUCT,
  PRODUCT_B,
  PROJECT,
  ROOT_FEATURE,
  SNAPSHOT,
  mountCatalog,
  ok,
  page,
  runtimeWith,
} from './harness';

afterEach(() => {
  cleanup();
  resetAllStores();
  window.history.replaceState(null, '', '/tasks');
});

const GOAL = {
  id: 'g1',
  title: 'Speed up delivery',
  description: 'Reduce lead time',
  periodLabel: '2026-Q4',
  startsOn: '2026-10-01',
  endsOn: '2026-12-31',
  ownerId: CURRENT_USER.id,
  status: 'active',
  outcomeStatus: 'pending',
  keyResults: [
    { id: 'kr1', goalId: 'g1', title: 'Cut cycle time', ownerId: CURRENT_USER.id, outcomeStatus: 'pending', version: 1 },
  ],
  productIds: [PRODUCT.id],
  projectIds: [PROJECT.id],
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

const INITIATIVE = {
  id: 'i1',
  title: 'Self-serve growth',
  description: 'Improve onboarding',
  ownerId: CURRENT_USER.id,
  status: 'active',
  goalIds: ['g1'],
  productIds: [PRODUCT.id],
  projectIds: [PROJECT.id],
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

const METRIC_1 = {
  id: 'm1',
  name: 'Lead time',
  unit: 'days',
  direction: 'lower_is_better',
  baseline: 12,
  target: 6,
  ownerId: CURRENT_USER.id,
  windowLabel: '2026-Q4',
  reviewOn: '2026-12-31',
  sourceKind: 'manual',
  sourceRef: null,
  featureId: ROOT_FEATURE.id,
  projectId: null,
  keyResultId: null,
  releaseId: null,
  status: 'missed',
  latestValue: 8,
  latestObservedOn: '2026-12-10',
  absoluteDelta: -4,
  relativeProgressPercent: 66.7,
  clampedProgressPercent: 66.7,
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
};

const METRIC_2 = {
  ...METRIC_1,
  id: 'm2',
  name: 'Critical incidents',
  unit: 'count',
  baseline: 0,
  target: 0,
  featureId: null,
  projectId: PROJECT.id,
  status: 'pending',
  latestValue: null,
  latestObservedOn: null,
  absoluteDelta: null,
  relativeProgressPercent: null,
  clampedProgressPercent: null,
};

const OBSERVATION_1 = {
  id: 'obs1',
  metricId: 'm1',
  value: 8,
  observedOn: '2026-12-10',
  recordedAt: '2026-12-10T08:00:00.000Z',
  sourceKind: 'manual',
  sourceRef: null,
  recordedBy: CURRENT_USER.id,
  learning: 'SSO handoff caused 2 days delay',
  supersedesId: null,
};

describe('ServerCatalog insights', () => {
  it('shows goals, metrics and observations, records results and creates follow-ups for a chosen product', async () => {
    let metrics = [METRIC_1, METRIC_2];
    let observations2: any[] = [];
    const { runtime, calls } = runtimeWith({
      'GET /v1/products/p1/features': () => page([ROOT_FEATURE]),
      'GET /v1/projects': () => page([PROJECT]),
      'GET /v1/projects/prj1/product-links': () =>
        page([{ id: 'pl1', productId: PRODUCT.id, mode: 'all', itemIds: [] }]),
      'GET /v1/goals': () => page([GOAL]),
      'POST /v1/goals': (body) => {
        const input = body as Record<string, any>;
        return ok({ ...GOAL, id: 'g2', title: input.title, status: input.status, keyResults: input.keyResults.map((kr: any, index: number) => ({ ...GOAL.keyResults[0], id: `kr${index + 2}`, title: kr.title })), version: 1 }, 201);
      },
      'GET /v1/initiatives': () => page([INITIATIVE]),
      'GET /v1/metrics': () => page(metrics),
      'GET /v1/metrics/m1/observations': () => page([OBSERVATION_1]),
      'GET /v1/metrics/m2/observations': () => page(observations2),
      'POST /v1/metrics/m2/observations': (body) => {
        const input = body as Record<string, any>;
        const created = {
          ...OBSERVATION_1,
          id: 'obs2',
          metricId: 'm2',
          value: input.value,
          observedOn: input.observedOn,
          learning: input.learning ?? '',
        };
        observations2 = [created];
        metrics = metrics.map((metric) =>
          metric.id === 'm2'
            ? { ...metric, status: 'met', latestValue: input.value, latestObservedOn: input.observedOn, absoluteDelta: 0 }
            : metric,
        );
        return ok(created, 201);
      },
      'POST /v1/metrics': (body) => {
        const input = body as Record<string, any>;
        return ok({ ...METRIC_1, ...input, id: 'm3', status: 'pending', latestValue: null }, 201);
      },
      'GET /v1/products': () => page([PRODUCT, PRODUCT_B]),
      'POST /v1/observations/obs2/follow-ups': (body) => {
        const input = body as Record<string, any>;
        return ok({
          id: 'fu1',
          observationId: 'obs2',
          targetKind: 'opportunity',
          productId: input.productId,
          opportunityId: 'o9',
          workItemId: null,
          createdBy: CURRENT_USER.id,
          createdAt: '2026-12-12T08:00:00.000Z',
        }, 201);
      },
    });

    const { destinations } = mountCatalog(PRODUCT, 'insights', runtime);
    expect(await screen.findByText('Speed up delivery')).toBeTruthy();
    expect(screen.getByText('Self-serve growth')).toBeTruthy();
    expect(await screen.findByText('Lead time')).toBeTruthy();

    const leadCard = screen.getByRole('region', { name: 'Metric Lead time' });
    expect(within(leadCard).getByText('Missed')).toBeTruthy();
    expect(within(leadCard).getByText('66.7% to target')).toBeTruthy();
    expect(within(leadCard).getByText(/Feature · Work/)).toBeTruthy();
    expect(await within(leadCard).findByText('SSO handoff caused 2 days delay')).toBeTruthy();

    const incidentCard = screen.getByRole('region', { name: 'Metric Critical incidents' });
    expect(within(incidentCard).getAllByText('Pending').length).toBeGreaterThanOrEqual(2);

    // Recording zero is stored as a real observation, not mistaken for pending.
    fireEvent.click(within(incidentCard).getByRole('button', { name: 'Log observation' }));
    const logForm = screen.getByRole('form', { name: 'Log observation' });
    fireEvent.change(within(logForm).getByLabelText('Observed value (count)'), { target: { value: '0' } });
    fireEvent.change(within(logForm).getByLabelText('Observed on'), { target: { value: '2026-12-11' } });
    fireEvent.click(within(logForm).getByRole('button', { name: 'Save observation' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'POST /v1/metrics/m2/observations')).toBe(true));
    const obsCall = calls.find((call) => call.key === 'POST /v1/metrics/m2/observations');
    expect(obsCall?.body).toEqual({
      value: 0,
      observedOn: '2026-12-11',
      sourceKind: 'manual',
      sourceRef: null,
      learning: '',
      supersedesId: null,
    });
    expect(obsCall?.headers['idempotency-key']).toBeTruthy();
    expect(await within(incidentCard).findByText('Met')).toBeTruthy();

    // Follow-up from a project metric can target a different linked product and links back to discovery.
    const createFollowUp = within(incidentCard).getByRole('button', { name: 'Create follow-up' }) as HTMLButtonElement;
    await waitFor(() => expect(createFollowUp.disabled).toBe(false));
    fireEvent.click(createFollowUp);
    const followForm = screen.getByRole('form', { name: 'Create follow-up' });
    await within(followForm).findByRole('option', { name: PRODUCT_B.name });
    fireEvent.change(within(followForm).getByLabelText('Product'), { target: { value: PRODUCT_B.id } });
    fireEvent.change(within(followForm).getByLabelText('Follow-up title'), { target: { value: 'Follow up SSO handoff' } });
    fireEvent.click(within(followForm).getByRole('button', { name: 'Create follow-up' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'POST /v1/observations/obs2/follow-ups')).toBe(true));
    const followCall = calls.find((call) => call.key === 'POST /v1/observations/obs2/follow-ups');
    expect(followCall?.body).toEqual({
      productId: PRODUCT_B.id,
      title: 'Follow up SSO handoff',
      ownerId: CURRENT_USER.id,
    });
    expect(followCall?.headers['idempotency-key']).toBeTruthy();
    expect(await within(incidentCard).findByText(/Follow-up created as an opportunity/)).toBeTruthy();
    fireEvent.click(within(incidentCard).getByRole('button', { name: /Open follow-up/ }));
    expect(destinations).toContainEqual({ kind: 'product', id: PRODUCT_B.id, tab: 'discovery' });

    // Create a goal with a key result and a metric bound to the feature.
    fireEvent.click(screen.getByRole('button', { name: 'New goal' }));
    const goalForm = screen.getByRole('form', { name: 'New goal' });
    fireEvent.change(within(goalForm).getByLabelText('Goal title'), { target: { value: 'Improve onboarding' } });
    fireEvent.change(within(goalForm).getByLabelText('Period'), { target: { value: '2027-Q1' } });
    fireEvent.change(within(goalForm).getByLabelText('Starts on'), { target: { value: '2027-01-01' } });
    fireEvent.change(within(goalForm).getByLabelText('Ends on'), { target: { value: '2027-03-31' } });
    fireEvent.change(within(goalForm).getByLabelText('Status'), { target: { value: 'active' } });
    fireEvent.click(within(goalForm).getByRole('button', { name: 'Save goal' }));
    expect(await within(goalForm).findByRole('alert')).toBeTruthy();
    fireEvent.change(within(goalForm).getByLabelText('Key result 1'), { target: { value: 'Cut setup time' } });
    fireEvent.click(within(goalForm).getByRole('button', { name: 'Save goal' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'POST /v1/goals')).toBe(true));
    expect(calls.find((call) => call.key === 'POST /v1/goals')?.body).toMatchObject({
      title: 'Improve onboarding',
      periodLabel: '2027-Q1',
      status: 'active',
      keyResults: [{ title: 'Cut setup time' }],
      productIds: [PRODUCT.id],
    });
    expect(calls.find((call) => call.key === 'POST /v1/goals')?.headers['idempotency-key']).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add metric' }));
    const metricForm = screen.getByRole('form', { name: 'Add metric' });
    fireEvent.change(within(metricForm).getByLabelText('Metric name'), { target: { value: 'Cycle time' } });
    fireEvent.click(within(metricForm).getByRole('button', { name: 'Save metric' }));
    await waitFor(() => expect(calls.some((call) => call.key === 'POST /v1/metrics')).toBe(true));
    expect(calls.find((call) => call.key === 'POST /v1/metrics')?.body).toMatchObject({
      name: 'Cycle time',
      featureId: ROOT_FEATURE.id,
      projectId: null,
      keyResultId: null,
      ownerId: CURRENT_USER.id,
    });
    expect(calls.find((call) => call.key === 'POST /v1/metrics')?.headers['idempotency-key']).toBeTruthy();
  }, 20000);

  it('defaults observation date to the workspace time zone day instead of UTC', async () => {
    // At 2026-12-11T18:30:00Z, UTC is Dec 11 while WIB (GMT+7) is already Dec 12.
    setSystemTime(new Date('2026-12-11T18:30:00.000Z'));
    try {
      useCalendarUiStore.setState({ primaryTimezone: 'WIB (GMT+7)' });
      const { runtime } = runtimeWith({
        'GET /v1/products/p1/features': () => page([ROOT_FEATURE]),
        'GET /v1/projects': () => page([PROJECT]),
        'GET /v1/projects/prj1/product-links': () =>
          page([{ id: 'pl1', productId: PRODUCT.id, mode: 'all', itemIds: [] }]),
        'GET /v1/goals': () => page([]),
        'GET /v1/initiatives': () => page([]),
        'GET /v1/metrics': () => page([METRIC_2]),
        'GET /v1/metrics/m2/observations': () => page([]),
      });
      mountCatalog(PRODUCT, 'insights', runtime);
      const card = await screen.findByRole('region', { name: 'Metric Critical incidents' });
      fireEvent.click(within(card).getByRole('button', { name: 'Log observation' }));
      const form = screen.getByRole('form', { name: 'Log observation' });
      expect((within(form).getByLabelText('Observed on') as HTMLInputElement).value).toBe('2026-12-12');
    } finally {
      setSystemTime();
    }
  }, 20000);

  it('shows observation recording only to KR/metric/goal owners or admins and hides it when the goal is closed', async () => {
    const member = SNAPSHOT.users.find((user) => user.orgRole === 'member' && user.id !== CURRENT_USER.id)!;
    const other = SNAPSHOT.users.find(
      (user) => user.orgRole === 'member' && user.id !== CURRENT_USER.id && user.id !== member.id,
    )!;
    const memberDataSource = {
      ...seedWorkspaceDataSource,
      loadInitialSnapshot: () => ({ ...SNAPSHOT, defaultUserId: member.id }),
    };

    const openGoal = {
      ...GOAL,
      id: 'g-open',
      ownerId: CURRENT_USER.id,
      status: 'active',
      keyResults: [
        { id: 'kr-member', goalId: 'g-open', title: 'Member KR', ownerId: member.id, outcomeStatus: 'pending', version: 1 },
        { id: 'kr-other', goalId: 'g-open', title: 'Other KR', ownerId: other.id, outcomeStatus: 'pending', version: 1 },
      ],
    };
    const closedGoal = {
      ...GOAL,
      id: 'g-closed',
      title: 'Closed goal',
      ownerId: member.id,
      status: 'closed',
      keyResults: [
        { id: 'kr-closed', goalId: 'g-closed', title: 'Closed KR', ownerId: member.id, outcomeStatus: 'met', version: 1 },
      ],
    };
    const krOwnedMetric = {
      ...METRIC_1,
      id: 'm-kr-owner',
      name: 'KR owned metric',
      ownerId: other.id,
      featureId: null,
      projectId: null,
      keyResultId: 'kr-member',
    };
    const metricOwnedMetric = {
      ...METRIC_1,
      id: 'm-metric-owner',
      name: 'Metric owned metric',
      ownerId: member.id,
      featureId: null,
      projectId: null,
      keyResultId: 'kr-other',
    };
    const readOnlyMetric = {
      ...METRIC_1,
      id: 'm-readonly',
      name: 'Reader only metric',
      ownerId: other.id,
      featureId: null,
      projectId: null,
      keyResultId: 'kr-other',
    };
    const closedGoalMetric = {
      ...METRIC_1,
      id: 'm-closed',
      name: 'Closed goal metric',
      ownerId: member.id,
      featureId: null,
      projectId: null,
      keyResultId: 'kr-closed',
    };

    const { runtime } = runtimeWith({
      'GET /v1/products/p1/features': () => page([ROOT_FEATURE]),
      'GET /v1/projects': () => page([PROJECT]),
      'GET /v1/projects/prj1/product-links': () =>
        page([{ id: 'pl1', productId: PRODUCT.id, mode: 'all', itemIds: [] }]),
      'GET /v1/goals': () => page([openGoal, closedGoal]),
      'GET /v1/initiatives': () => page([]),
      'GET /v1/metrics': () => page([krOwnedMetric, metricOwnedMetric, readOnlyMetric, closedGoalMetric]),
      'GET /v1/metrics/m-kr-owner/observations': () => page([]),
      'GET /v1/metrics/m-metric-owner/observations': () => page([]),
      'GET /v1/metrics/m-readonly/observations': () => page([]),
      'GET /v1/metrics/m-closed/observations': () => page([]),
    });

    render(
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['tasks']} migrated={['tasks']}>
          <AchillesProvider dataSource={memberDataSource}>
            <ServerCatalog product={PRODUCT} tab="insights" open={() => {}} />
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>,
    );

    const krCard = await screen.findByRole('region', { name: 'Metric KR owned metric' });
    const metricCard = screen.getByRole('region', { name: 'Metric Metric owned metric' });
    const readerCard = screen.getByRole('region', { name: 'Metric Reader only metric' });
    const closedCard = screen.getByRole('region', { name: 'Metric Closed goal metric' });

    expect(within(krCard).getByRole('button', { name: 'Log observation' })).toBeTruthy();
    expect(within(metricCard).getByRole('button', { name: 'Log observation' })).toBeTruthy();
    expect(within(readerCard).queryByRole('button', { name: 'Log observation' }) === null).toBe(true);
    expect(within(readerCard).queryByRole('button', { name: 'Correct latest' }) === null).toBe(true);
    expect(within(closedCard).queryByRole('button', { name: 'Log observation' }) === null).toBe(true);
    expect(within(closedCard).queryByRole('button', { name: 'Correct latest' }) === null).toBe(true);
  });
});
