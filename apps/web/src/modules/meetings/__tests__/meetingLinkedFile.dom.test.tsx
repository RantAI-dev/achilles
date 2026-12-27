// The meeting stage's co-view file is read from the server by id: a doc created on the
// server is co-viewed under its server title, and a refused read shows no co-view button.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { MeetingsModule } from '../MeetingsModule';
import { setActiveMeetingId } from '../state/meetingsNav';
import { ALEX_ID, JORDAN_ID, setupMeetingPageEnvironment } from './meetingPageHarness';
import {
  readerSetup,
  refused,
  tick,
  type ReaderSetup,
} from '../../workspace/drive/__tests__/workspaceReadersHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(async () => {
  cleanup();
  resetAllStores();
  await tick(20);
});

function mount(setup: ReaderSetup) {
  setup.demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    setup.demo
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider
            dataSource={{
              ...seedWorkspaceDataSource,
              id: `seed-${ALEX_ID}`,
              loadInitialSnapshot: () => ({
                ...seedWorkspaceDataSource.loadInitialSnapshot(),
                defaultUserId: ALEX_ID,
              }),
            }}
          >
            <MeetingsModule />
            <Toaster />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

/** A meeting whose calendar event names `agendaDocId`, opened as Alex. */
async function arrange(setup: ReaderSetup, agendaDocId: string) {
  setup.demo.fetch.setActingUser(ALEX_ID);
  const event = await setup.api<{ id: string }>('POST', '/v1/calendar/events', {
    title: 'Linked file sync',
    attendeeIds: [JORDAN_ID],
    agendaDocId,
    isAllDay: false,
    startLocal: '2036-02-01T09:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
  });
  const linked = await setup.api<{ conference: { meetingId: string } }>(
    'POST',
    `/v1/calendar/events/${event.id}/conference`,
    {}
  );
  setActiveMeetingId(linked.conference.meetingId);
  return linked.conference.meetingId;
}

describe('meeting linked file from the server', () => {
  it('a doc created on the server is co-viewed under its server title', async () => {
    const setup = readerSetup();
    setup.demo.fetch.setActingUser(ALEX_ID);
    const docId = await setup.createAsset('doc', 'Server Meeting Agenda');
    await arrange(setup, docId);
    mount(setup);
    expect(await screen.findByRole('button', { name: /^Server Meeting Agenda/ })).toBeTruthy();
  });

  it('a refused linked file shows no co-view button', async () => {
    const setup = readerSetup((path) =>
      path.startsWith(`/v1/workspace/assets/`) && !path.includes('?') ? refused(403) : null
    );
    setup.demo.fetch.setActingUser(ALEX_ID);
    const docId = await setup.createAsset('doc', 'Server Meeting Agenda');
    await arrange(setup, docId);
    mount(setup);
    await waitFor(() =>
      expect(setup.recorded.some((p) => p.endsWith(`/v1/workspace/assets/${docId}`))).toBe(true)
    );
    await tick(200);
    expect(screen.queryAllByText(/Co-Viewing Active Doc/)).toHaveLength(0);
    expect(screen.queryAllByText('Meeting doc')).toHaveLength(0);
  });
});
