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
import { createMockServer, TASK_ID } from '../items/__tests__/mockServer';

afterEach(() => resetAllStores());

it('mounts the live registry through the production capability list and restores it on browser Back', async () => {
  const server = createMockServer({});
  const runtime = createAppRuntime(API_ONLY, null, { fetch: server.fetch });
  const capabilities = ['tasks', 'contacts'];
  runtime.setCapabilities(capabilities);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  window.history.replaceState(null, '', '/tasks?view=all');
  render(<QueryClientProvider client={client}>
    <RuntimeProvider runtime={runtime}>
      <AccessProvider config={API_ONLY} capabilities={capabilities}>
        <AchillesProvider dataSource={emptyDataSource(server.me)}>
          <TooltipProvider><TasksModule /></TooltipProvider>
        </AchillesProvider>
      </AccessProvider>
    </RuntimeProvider>
  </QueryClientProvider>);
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
