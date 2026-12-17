// Calendar workspace readers: the popover's agenda doc is read by id from the server, and
// Smart Schedule picks its agenda from the server's first visible doc — never from seed data.
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Popover } from '@base-ui/react/popover';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import type { EventResponse } from '../../../api/clients/calendar';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { addDays, getTodayIso } from '../../../lib/schedule';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { resetAllStores } from '../../../store/resetRegistry';
import { CalendarModule } from '../CalendarModule';
import { useSmartScheduleAgenda } from '../useSmartScheduleAgenda';
import { EventPopoverBody } from '../EventPopoverContent';
import { mapEventResponseToView } from '../calendarMappers';
import {
  ALEX_ID,
  JORDAN_ID,
  dataSourceForUser,
  setupMeetingPageEnvironment,
} from '../../meetings/__tests__/meetingPageHarness';
import { workspaceKeys } from '../../../api/queries/workspaceKeys';
import {
  readerSetup,
  refused,
  renderOnDemo,
  tick,
  workspaceCalls,
  type ReaderSetup,
} from '../../workspace/drive/__tests__/workspaceReadersHarness';

const SEED_DOC_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';

beforeEach(setupMeetingPageEnvironment);
afterEach(async () => {
  cleanup();
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(20);
});

async function createEventWithAgenda(setup: ReaderSetup, agendaDocId: string) {
  const created = await setup.api<{ id: string }>('POST', '/v1/calendar/events', {
    title: 'Agenda sync',
    attendeeIds: [JORDAN_ID],
    agendaDocId,
    isAllDay: false,
    startLocal: '2036-02-01T09:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
  });
  const row = await setup.api<EventResponse>('GET', `/v1/calendar/events/${created.id}`);
  return mapEventResponseToView(row, 'UTC');
}

function mountPopover(
  setup: ReaderSetup,
  view: ReturnType<typeof mapEventResponseToView>,
  client?: QueryClient
) {
  setup.demo.fetch.setActingUser(ALEX_ID);
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    setup.demo
  );
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
          <Popover.Root open onOpenChange={() => {}}>
            <Popover.Trigger>Open event</Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner>
                <Popover.Popup>
                  <EventPopoverBody event={view} roomById={new Map()} onClose={() => {}} onEdit={() => {}} />
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

describe('popover agenda doc from the server', () => {
  it('a doc created on the server opens as the agenda', async () => {
    const setup = readerSetup();
    setup.demo.fetch.setActingUser(ALEX_ID);
    const docId = await setup.createAsset('doc', 'Server Agenda Doc');
    const view = await createEventWithAgenda(setup, docId);
    mountPopover(setup, view);
    expect(await screen.findByRole('button', { name: 'Agenda' })).toBeTruthy();
  });

  it('a refused agenda doc shows no Agenda button', async () => {
    const setup = readerSetup((path) =>
      path === `/v1/workspace/assets/${SEED_DOC_ID}` ? refused(403) : null
    );
    setup.demo.fetch.setActingUser(ALEX_ID);
    const view = await createEventWithAgenda(setup, SEED_DOC_ID);
    mountPopover(setup, view);
    expect(await screen.findByText('Agenda sync')).toBeTruthy();
    await waitFor(() =>
      expect(setup.recorded.some((p) => p.endsWith(`/v1/workspace/assets/${SEED_DOC_ID}`))).toBe(true)
    );
    await tick(150);
    expect(screen.queryAllByRole('button', { name: 'Agenda' })).toHaveLength(0);
  });

  it('a refused refetch hides an agenda a good read showed', async () => {
    let refusing = false;
    let docId = '';
    const setup = readerSetup((path) =>
      refusing && docId && path === `/v1/workspace/assets/${docId}` ? refused(403) : null
    );
    setup.demo.fetch.setActingUser(ALEX_ID);
    docId = await setup.createAsset('doc', 'Refetch Agenda Doc');
    const view = await createEventWithAgenda(setup, docId);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mountPopover(setup, view, client);
    expect(await screen.findByRole('button', { name: 'Agenda' })).toBeTruthy();
    refusing = true;
    await client.invalidateQueries({ queryKey: workspaceKeys.assets(0) });
    await waitFor(() =>
      expect(screen.queryAllByRole('button', { name: 'Agenda' })).toHaveLength(0)
    );
    expect(screen.getByText('Agenda sync')).toBeTruthy();
  });
});

describe('Smart Schedule agenda from the server', () => {
  function mountCalendar(setup: ReaderSetup) {
    // A persisted workspace from an earlier mount would restore its saved snapshot and
    // preferences over this test's; start from the seed snapshot.
    window.localStorage.removeItem('achilles:workspace:v1');
    useCalendarUiStore.setState({
      selectedDate: addDays(getTodayIso(), 7),
      viewMode: 'week',
      primaryTimezone: 'UTC (GMT+0)',
      secondaryTimezone: 'none',
      layers: { personal: true, team: true, rooms: true },
      showNonWorkingDays: false,
      createEventModalOpen: false,
      createEventPrefill: null,
    });
    return renderOnDemo(setup, (
      <>
        <CalendarModule />
        <Toaster />
      </>
    ));
  }

  it('creates the event with the server doc as its agenda', async () => {
    const bodies: { agendaDocId?: unknown }[] = [];
    const setup = readerSetup((path, base, init) => {
      if (path === '/v1/calendar/events' && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)) as { agendaDocId?: unknown });
      }
      return base(path, init);
    });
    const docId = await setup.createAsset('doc', 'Fresh Smart Agenda');
    mountCalendar(setup);
    expect(workspaceCalls(setup.recorded)).toEqual([]);
    await userEvent.click(await screen.findByRole('button', { name: /Smart Schedule/i }));
    await waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0].agendaDocId).toBe(docId);
  });

  it('with no server doc it says so and creates the event without an agenda', async () => {
    const bodies: { agendaDocId?: unknown }[] = [];
    const setup = readerSetup((path, base, init) => {
      if (path === '/v1/calendar/events' && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)) as { agendaDocId?: unknown });
        return base(path, init);
      }
      if (path.includes('/v1/workspace/assets')) return Response.json({ data: [], nextCursor: null });
      if (path.includes('/v1/workspace/spaces')) return Response.json({ data: [], nextCursor: null });
      return base(path, init);
    });
    mountCalendar(setup);
    expect(workspaceCalls(setup.recorded)).toEqual([]);
    await userEvent.click(await screen.findByRole('button', { name: /Smart Schedule/i }));
    await waitFor(() => expect(bodies.length).toBe(1));
    // No agenda in the create request: the reader fell back to none, not to seed data.
    // (The demo door refuses the conference Smart Schedule names, so the create itself
    // is not asserted here.)
    expect(bodies[0].agendaDocId).toBeNull();
  });

  it('a second click with slow reads sends the newer doc', async () => {
    const bodies: { agendaDocId?: unknown }[] = [];
    const setup = readerSetup(async (path, base, init) => {
      if (path === '/v1/calendar/events' && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)) as { agendaDocId?: unknown });
        return base(path, init);
      }
      if (path.includes('/v1/workspace/')) await tick(150);
      return base(path, init);
    });
    const doc1 = await setup.createAsset('doc', 'First Agenda');
    mountCalendar(setup);
    await userEvent.click(await screen.findByRole('button', { name: /Smart Schedule/i }));
    await waitFor(() => expect(bodies.length).toBe(1), { timeout: 4000 });
    expect(bodies[0].agendaDocId).toBe(doc1);
    const doc2 = await setup.createAsset('doc', 'Newer Agenda');
    await userEvent.click(screen.getByRole('button', { name: /Smart Schedule/i }));
    await waitFor(() => expect(bodies.length).toBe(2), { timeout: 4000 });
    expect(bodies[1].agendaDocId).toBe(doc2);
  });

  it('when the files cannot load it still creates, without an agenda', async () => {
    const bodies: { agendaDocId?: unknown }[] = [];
    const setup = readerSetup((path, base, init) => {
      if (path === '/v1/calendar/events' && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)) as { agendaDocId?: unknown });
        return base(path, init);
      }
      if (path.includes('/v1/workspace/')) return refused(500);
      return base(path, init);
    });
    mountCalendar(setup);
    await userEvent.click(await screen.findByRole('button', { name: /Smart Schedule/i }));
    await waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0].agendaDocId).toBeNull();
  });
});

function AgendaProbe() {
  const load = useSmartScheduleAgenda();
  const [result, setResult] = useState('not-loaded');
  return (
    <>
      <button type="button" onClick={() => void load().then((r) => setResult(r.status))}>
        Load agenda
      </button>
      <div data-testid="agenda-status">{result}</div>
    </>
  );
}

describe('agenda hook statuses', () => {
  it('a 500 reading Spaces is error, not empty', async () => {
    const setup = readerSetup((path, base, init) =>
      path.includes('/v1/workspace/spaces') ? refused(500) : base(path, init)
    );
    renderOnDemo(setup, <AgendaProbe />);
    await userEvent.click(screen.getByRole('button', { name: 'Load agenda' }));
    await waitFor(() => expect(screen.getByTestId('agenda-status').textContent).toBe('error'));
  });

  it('a settled read with no docs is empty', async () => {
    const setup = readerSetup((path) => {
      if (path.includes('/v1/workspace/assets')) return Response.json({ data: [], nextCursor: null });
      if (path.includes('/v1/workspace/spaces')) return Response.json({ data: [], nextCursor: null });
      return null;
    });
    renderOnDemo(setup, <AgendaProbe />);
    await userEvent.click(screen.getByRole('button', { name: 'Load agenda' }));
    await waitFor(() => expect(screen.getByTestId('agenda-status').textContent).toBe('empty'));
  });

  it('without the workspace door the hook is off and sends nothing', async () => {
    const setup = readerSetup();
    renderOnDemo(setup, <AgendaProbe />, {
      config: { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' },
      capabilities: [],
    });
    await userEvent.click(screen.getByRole('button', { name: 'Load agenda' }));
    await waitFor(() => expect(screen.getByTestId('agenda-status').textContent).toBe('off'));
    expect(workspaceCalls(setup.recorded)).toEqual([]);
  });
});
