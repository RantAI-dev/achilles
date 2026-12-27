import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AccessProvider } from '../../../../api/AccessProvider';
import { RuntimeProvider } from '../../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../../api/runtime';
import { API_ONLY } from '../../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../../components/ui/tooltip';
import { emptyDataSource } from '../../../../data/emptySnapshot';
import { AchillesProvider } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { TasksModule } from '../../TasksModule';
import { openNotificationTarget } from '../../../../lib/notifications/targetNav';
import { localDay } from '../../workQuery/contract';
import { createMockServer, TASK_ID, OWNER_ID, STANDALONE_ID } from '../items/__tests__/mockServer';

afterEach(() => resetAllStores());

function mount(server: ReturnType<typeof createMockServer>, url: string) {
  const runtime = createAppRuntime(API_ONLY, null, { fetch: server.fetch });
  const capabilities = ['tasks', 'contacts'];
  runtime.setCapabilities(capabilities);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  window.history.replaceState(null, '', url);
  render(<QueryClientProvider client={client}>
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={capabilities}>
        <AchillesProvider dataSource={emptyDataSource(server.me)}>
          <TooltipProvider><TasksModule /></TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  </QueryClientProvider>);
}

it('mounts the live registry through the production capability list and restores it on browser Back', async () => {
  const server = createMockServer({});
  mount(server, '/tasks?view=all');
  fireEvent.click(await screen.findByText('Review onboarding copy'));
  await waitFor(() => expect(window.location.search).toBe('?item=' + TASK_ID));
  await waitFor(() => expect(server.requests.some(r => r.pathname === '/v1/work-items/' + TASK_ID)).toBe(true));
  act(() => {
    window.history.replaceState(null, '', '/tasks?view=all');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('Review onboarding copy')).toBeTruthy();
  expect(window.location.search).toBe('?view=all');
}, 20000);

it('applies personal buckets across all pages and retains them when opening a result', async () => {
  const server = createMockServer({ pageSize: 1 });
  Object.assign(server.state.details.get(TASK_ID)!, { dueOn: '2000-01-01', assigneeId: OWNER_ID });
  Object.assign(server.state.details.get(STANDALONE_ID)!, { dueOn: localDay(), assigneeId: OWNER_ID });
  mount(server, '/tasks');
  fireEvent.click(await screen.findByText('Personal follow-up'));
  expectAbsent(screen.queryByText('Review onboarding copy'));
  expect(server.requests.filter(r => r.pathname === '/v1/work-items')
    .every(r => r.search.get('assigneeId') === OWNER_ID)).toBe(true);
  act(() => {
    window.history.replaceState(null, '', '/tasks?my=overdue');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  expect(await screen.findByText('Review onboarding copy')).toBeTruthy();
  expectAbsent(screen.queryByText('Personal follow-up'));
  expectAbsent(screen.queryByText('Ship brief'));
  expect(server.requests.some(r => r.search.has('cursor'))).toBe(true);
}, 20000);

it('opens a work_item notification in ServerWork and shows an unavailable panel when it cannot be opened', async () => {
  const server = createMockServer({});
  mount(server, '/tasks?view=all');
  expect(await screen.findByText('Review onboarding copy')).toBeTruthy();

  act(() => {
    openNotificationTarget(
      {
        kind: 'work_assigned',
        isRestricted: false,
        target: { type: 'work_item', id: TASK_ID, parentId: null },
      },
      () => {},
    );
  });
  expect(await screen.findByRole('complementary', { name: 'WRK-2 details' })).toBeTruthy();

  act(() => {
    openNotificationTarget(
      {
        kind: 'work_comment',
        isRestricted: false,
        target: { type: 'work_item', id: '0193b2c4-9999-7999-8999-999999999999', parentId: null },
      },
      () => {},
    );
  });
  expect(await screen.findByText('Work item unavailable')).toBeTruthy();
  expect(await screen.findByText('This work item is not available.')).toBeTruthy();
}, 20000);
