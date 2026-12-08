import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { NewMeetingDialog } from '../NewMeetingDialog';

const ALEX_ID = usersFixture[0].id;

/** Mounts the dialog alone on the demo door, with a gate that holds the calendar event POST. */
function mount() {
  const demo = createDemoRuntime();
  demo.fetch.setActingUser(ALEX_ID);
  let eventPosts = 0;
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = demo.fetch;
  demo.fetch = Object.assign(
    async (path: string, init?: RequestInit) => {
      if (path === '/v1/calendar/events' && (init?.method ?? 'GET') === 'POST') {
        eventPosts += 1;
        await gate;
      }
      return original(path, init);
    },
    original,
  ) as typeof original;
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${ALEX_ID}`,
              loadInitialSnapshot: () => ({ ...seedWorkspaceDataSource.loadInitialSnapshot(), defaultUserId: ALEX_ID }),
            }}
          >
            <NewMeetingDialog open onOpenChange={() => {}} />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return { eventCount: () => eventPosts, release: () => release?.() };
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('NewMeetingDialog submit guard', () => {
  it('double-clicking Create Meeting with Add to calendar creates one event', async () => {
    const user = userEvent.setup();
    const { eventCount, release } = mount();

    await user.type(await screen.findByLabelText('Meeting Title'), 'Weekly product sync');
    await user.click(screen.getByRole('button', { name: 'Scheduled' }));
    const submit = screen.getByRole('button', { name: 'Create Meeting' });
    await user.click(submit);
    await waitFor(() => expect(eventCount()).toBe(1));
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    await user.click(submit);
    release();

    await waitFor(() => expect(eventCount()).toBe(1));
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
  });
});
