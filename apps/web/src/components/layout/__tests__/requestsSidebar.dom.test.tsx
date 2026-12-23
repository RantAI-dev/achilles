import { afterEach, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { scriptedRuntime, tick } from '../../../auth/__tests__/fakeServer';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { TooltipProvider } from '../../ui/tooltip';
import { ContextSidebar } from '../ContextSidebar';

function OpenRequests() {
  const { setActiveModule } = useAchilles();
  useEffect(() => setActiveModule('approvals'), [setActiveModule]);
  return null;
}

function mount(mode: 'api' | 'demo') {
  const { runtime, calls } = scriptedRuntime({});
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={{ mode, hybrid: false }} capabilities={['approvals']} migrated={['approvals']}>
          <AchillesProvider dataSource={seedWorkspaceDataSource}>
            <TooltipProvider>
              <OpenRequests />
              <ContextSidebar />
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );
  return calls;
}

afterEach(async () => {
  await tick(10);
});

it('keeps the demo queues and archive out of server Requests, which has its own tabs', () => {
  const calls = mount('api');
  expectAbsent(screen.queryByText('Pending My Approval'));
  expectAbsent(screen.queryByText('Base Archive'));
  expect(calls.filter((call) => call.key.includes('/v1/workspace'))).toEqual([]);
});

it('still shows the queues in the demo', () => {
  mount('demo');
  expect(screen.getByText('Pending My Approval')).toBeTruthy();
});
