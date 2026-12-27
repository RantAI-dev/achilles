import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { createAppRuntime } from '../../../api/runtime';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { API_ONLY, envelope, tick } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { expectAbsent } from '../../../test/expectAbsent';
import type { WorkspaceDataSource, WorkspaceSnapshot } from '../../../data/dataSource';
import { useServerNavigation } from '../../tasks/serverWork/navigation';
import { HomeModule } from '../HomeModule';

const personaId = (email: string) => usersFixture.find((u) => u.email === email)!.id;
const ALEX_ID = personaId('alex@rantai.test');
const MAYA_ID = personaId('maya@rantai.test');
const BUY_ID = '33333333-3333-5333-8333-333333333331';
const SELF_ID = '33333333-3333-5333-8333-333333333332';
const REQUEST_ID = '44444444-4444-5444-8444-444444444441';

function approvalSnapshot(): WorkspaceDataSource {
  const snapshot: WorkspaceSnapshot = seedWorkspaceDataSource.loadInitialSnapshot();
  snapshot.approvals = [
    {
      id: BUY_ID,
      code: 'APR-901',
      title: 'Buy monitor',
      category: 'Purchase Request',
      requesterId: MAYA_ID,
      amount: '$500',
      summary: 'Monitor for the studio.',
      submittedAt: 'Today, 09:00',
      status: 'pending',
      chatChannelId: '',
      chain: [{ approverId: ALEX_ID, roleLabel: 'Manager', state: 'current' }],
    },
    {
      id: SELF_ID,
      code: 'APR-902',
      title: 'Self buy',
      category: 'Purchase Request',
      requesterId: ALEX_ID,
      amount: '$50',
      summary: 'Own request.',
      submittedAt: 'Today, 09:05',
      status: 'pending',
      chatChannelId: '',
      chain: [{ approverId: ALEX_ID, roleLabel: 'Manager', state: 'current' }],
    },
  ];
  return {
    ...seedWorkspaceDataSource,
    id: 'home-requests-test',
    loadInitialSnapshot: () => snapshot,
  };
}

function mountDemo(dataSource: WorkspaceDataSource, extra?: ReactNode) {
  const demo = createDemoRuntime();
  demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode: 'demo', hybrid: false }} capabilities={[]} migrated={[]}>
          <AchillesProvider dataSource={dataSource}>
            <TooltipProvider>
              {extra}
              <HomeModule />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
}

function requestFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    requestNumber: 'REQ-901',
    serviceId: 'work_request',
    formVersion: 1,
    title: 'API request inbox item',
    description: 'Please review this request.',
    answers: {},
    reporterId: MAYA_ID,
    projectId: null,
    destinationTeamId: null,
    priority: 'medium',
    sourceKind: null,
    sourceId: null,
    decisionStatus: 'pending',
    decisionReason: null,
    reviewerId: null,
    fulfillmentMode: 'none',
    fulfillmentStatus: 'not_started',
    fulfillmentStepId: null,
    resultItemId: null,
    resultItemKey: null,
    hasResultAccess: false,
    steps: [],
    revision: 1,
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function mountApiRequests(handler: (url: URL) => Response | Promise<Response>, extra?: ReactNode) {
  const calls: URL[] = [];
  const fetch = async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://api.test');
    calls.push(url);
    return handler(url);
  };
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated: ['approvals', 'home'] });
  runtime.setCapabilities(['approvals', 'home']);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['approvals', 'home']} migrated={['approvals', 'home']}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              {extra}
              <HomeModule />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return { calls, queryClient };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  resetAllStores();
  await tick(10);
});

describe('Home Requests quick actions', () => {
  it('uses the shared Requests approval operation, including self-check and fulfillment', async () => {
    let shell: ReturnType<typeof useAchilles> | null = null;
    function Probe() {
      shell = useAchilles();
      return null;
    }
    mountDemo(approvalSnapshot(), <Probe />);
    const inbox = await screen.findByRole('region', { name: 'Inbox' });
    expect(await within(inbox).findByText('Buy monitor')).toBeTruthy();
    expectAbsent(within(inbox).queryByText('Self buy'));
    expectAbsent(within(inbox).queryByRole('button', { name: 'Approve Self buy' }));

    const user = userEvent.setup();
    await user.click(within(inbox).getByRole('button', { name: 'Approve Buy monitor' }));
    await waitFor(() => {
      expect(shell!.approvals.find((approval) => approval.id === BUY_ID)?.status).toBe('approved');
    });
    const fulfillment = shell!.tasks.filter(
      (task) => task.sourceModule === 'approvals' && task.sourceEntityId === BUY_ID,
    );
    expect(fulfillment).toHaveLength(1);
    expect(fulfillment[0]?.sourceLabel).toBe('Requests');
    await waitFor(() => {
      expectAbsent(within(inbox).queryByRole('button', { name: 'Approve Buy monitor' }));
    });
  });
});

describe('Home API Requests inbox', () => {
  it('uses the authoritative inbox, opens Requests, and never filters decisions by focus', async () => {
    let shell: ReturnType<typeof useAchilles> | null = null;
    function Probe() {
      shell = useAchilles();
      return null;
    }
    function FocusControl() {
      const nav = useServerNavigation();
      return (
        <>
          <button type="button" onClick={() => nav.setFocus('product:55555555-5555-5555-8555-555555555555')}>
            Focus product
          </button>
          <button type="button" onClick={() => nav.setFocus('project:66666666-6666-5666-8666-666666666666')}>
            Focus project
          </button>
        </>
      );
    }
    const { calls } = mountApiRequests(
      (url) => {
        if (url.pathname === '/v1/requests' && url.searchParams.get('queue') === 'inbox') {
          return Response.json({ data: [requestFixture()], nextCursor: null });
        }
        return envelope(404, 'not_found');
      },
      <>
        <Probe />
        <FocusControl />
      </>,
    );

    const inbox = await screen.findByRole('region', { name: 'Inbox' });
    expect(await within(inbox).findByText('API request inbox item')).toBeTruthy();
    expect(within(inbox).queryAllByRole('button', { name: /Approve/ })).toHaveLength(0);
    expectAbsent(screen.queryByText('New 27" Monitor ($450)'));
    expect(calls.filter((url) => url.pathname === '/v1/requests')).toHaveLength(1);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Focus product' }));
    await user.click(screen.getByRole('button', { name: 'Focus project' }));
    await waitFor(() => {
      expect(within(inbox).getByText('API request inbox item')).toBeTruthy();
    });
    expect(calls.filter((url) => url.pathname === '/v1/requests')).toHaveLength(1);
    expect(calls.every((url) => !url.searchParams.has('focusKind') && !url.searchParams.has('focusId'))).toBe(true);

    await user.click(within(inbox).getByRole('button', { name: /API request inbox item/ }));
    expect(shell!.activeModule).toBe('approvals');
  });

  it('shows an error with retry, and a denial with no cached requests', async () => {
    let failing = true;
    mountApiRequests((url) => {
      if (url.pathname !== '/v1/requests') return envelope(404, 'not_found');
      if (failing) return envelope(500, 'internal', { message: 'Boom.' });
      return Response.json({ data: [requestFixture({ id: REQUEST_ID, title: 'Recovered request' })], nextCursor: null });
    });
    const inbox = await screen.findByRole('region', { name: 'Inbox' });
    expect(await within(inbox).findByText('Requests couldn’t be loaded.')).toBeTruthy();
    failing = false;
    await userEvent.setup().click(within(inbox).getByRole('button', { name: 'Retry' }));
    expect(await within(inbox).findByText('Recovered request')).toBeTruthy();

    cleanup();
    resetAllStores();
    await tick(10);
    mountApiRequests((url) =>
      url.pathname === '/v1/requests'
        ? envelope(403, 'permission_denied', { message: 'No access.' })
        : envelope(404, 'not_found'),
    );
    const deniedInbox = await screen.findByRole('region', { name: 'Inbox' });
    expect(await within(deniedInbox).findByText('Requests aren’t available to you.')).toBeTruthy();
    expectAbsent(screen.queryByText('Recovered request'));
    expectAbsent(screen.queryByText('New 27" Monitor ($450)'));
  });

  it('keeps loaded inbox requests when Load more fails and retries with Try again', async () => {
    let failSecond = true;
    mountApiRequests((url) => {
      if (url.pathname !== '/v1/requests') return envelope(404, 'not_found');
      if (url.searchParams.get('cursor') === 'req-2') {
        if (failSecond) return envelope(500, 'internal', { message: 'Temporary error.' });
        return Response.json({
          data: [requestFixture({ id: '44444444-4444-5444-8444-444444444442', title: 'Second inbox request' })],
          nextCursor: null,
        });
      }
      return Response.json({
        data: [requestFixture({ id: REQUEST_ID, title: 'First inbox request' })],
        nextCursor: 'req-2',
      });
    });
    const inbox = await screen.findByRole('region', { name: 'Inbox' });
    expect(await within(inbox).findByText('First inbox request')).toBeTruthy();

    const user = userEvent.setup();
    await user.click(within(inbox).getByRole('button', { name: 'Load more' }));
    const retry = await within(inbox).findByRole('button', { name: 'Try again' });
    expect(within(inbox).getByText('First inbox request')).toBeTruthy();
    expect(within(inbox).getByRole('alert')).toBeTruthy();

    failSecond = false;
    await user.click(retry);
    expect(await within(inbox).findByText('Second inbox request')).toBeTruthy();
    expect(within(inbox).getByText('First inbox request')).toBeTruthy();
    expectAbsent(within(inbox).queryByRole('button', { name: 'Try again' }));
  });
});
