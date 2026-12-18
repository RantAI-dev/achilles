// The Calendar on the real demo handlers, so a save is judged by the rows the list returns after it.
// Occurrence rows carry `seriesId`, `recurrenceInstanceStart` and `rrule`, as the server sends them.
import { useMemo, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EventResponse } from '../../../api/clients/calendar';
import { useCalendarEvents, useOrgCalendarSettings, useRooms } from '../../../api/queries/useCalendar';
import { useDirectory } from '../../../api/queries/useContacts';
import { useTeams } from '../../../api/queries/useTeams';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import { DemoStore } from '../../../demo/store';
import { createDemoFetchWithStore } from '../../../demo/transport';
import { getTimezoneIana, getWeekDates, type TimezoneId } from '../../../lib/schedule';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { useActingCaller } from '../../../store/useActingCaller';
import { CalendarModule } from '../CalendarModule';
import { calendarNowInZone } from '../calendarNow';
import { buildViewWindow, eventOccursOnDate, mapEventResponseToView, type CalendarViewEvent } from '../calendarMappers';
import { EventFormModal } from '../EventFormModal';

export const TITLE = 'Vendor contract review';
const MODULES = ['calendar', 'calendar.settings', 'calendar.recurrence', 'contacts', 'teams'];
export const UTC: TimezoneId = 'UTC (GMT+0)';

function check(ok: boolean, message: string): void {
  if (!ok) throw new Error(message);
}

type User = ReturnType<typeof userEvent.setup>;
export interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

export interface Desk {
  user: User;
  sent: Sent[];
  call(method: string, path: string, body?: unknown): Promise<Response>;
  create(body: Record<string, unknown>): Promise<EventResponse>;
  /** Mounts the Calendar on the week of `date`, in the viewer's zone; `full` mounts the real CalendarModule. */
  mount(date: string, zone?: TimezoneId, options?: { full?: boolean }): Promise<void>;
  /** The start of every live row of the series created here, across about six months, in order. */
  starts(): Promise<string[]>;
  patches(): Sent[];
  /** A GET of this path never answers, as while the series is still loading. */
  hold?: string;
}

// SeriesEditHost skips the week grid's 168 buttons that made every role query slow; recurrence.dom.test.tsx and the other suites mount the full CalendarModule.
function SeriesEditHost() {
  const {
    selectedDate: pickedDate,
    setSelectedDate,
    primaryTimezone,
    createEventModalOpen,
    setCreateEventModalOpen,
    createEventPrefill,
    openCreateEventModal,
  } = useCalendarUiStore();
  const { id: callerId, isGuest } = useActingCaller();
  const [editingEvent, setEditingEvent] = useState<CalendarViewEvent | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<CalendarViewEvent | null>(null);
  const ianaTimeZone = getTimezoneIana(primaryTimezone);
  const calSettings = useOrgCalendarSettings();
  const selectedDate = pickedDate || calendarNowInZone(Date.now(), ianaTimeZone).dateIso;
  const holidayByDate = useMemo(() => new Map(calSettings.holidays.map((h) => [h.date, h])), [calSettings.holidays]);
  const fullWeekDates = useMemo(() => getWeekDates(selectedDate, calSettings.weekStartsOn), [selectedDate, calSettings.weekStartsOn]);
  const viewWindow = useMemo(
    () => buildViewWindow('week', selectedDate, fullWeekDates, [], ianaTimeZone),
    [selectedDate, fullWeekDates, ianaTimeZone]
  );
  const eventsQuery = useCalendarEvents(viewWindow, { includeCancelled: true });
  const roomsQuery = useRooms({ enabled: !isGuest });
  const teamsQuery = useTeams({ enabled: !isGuest });
  const directoryQuery = useDirectory({ enabled: !isGuest });
  const rooms = roomsQuery.data ?? [];
  const callerTeams = useMemo(() => {
    if (isGuest) return [];
    const dirTeamIds = new Set(directoryQuery.data?.find((d) => d.id === callerId)?.teamIds ?? []);
    return (teamsQuery.data ?? []).filter((t) => t.leadId === callerId || dirTeamIds.has(t.id));
  }, [isGuest, teamsQuery.data, directoryQuery.data, callerId]);
  const occurrences = useMemo(() => {
    const mapped = (eventsQuery.data ?? []).map((ev) => mapEventResponseToView(ev, ianaTimeZone));
    return fullWeekDates.flatMap((iso) => mapped.filter((ev) => eventOccursOnDate(ev, iso)));
  }, [eventsQuery.data, ianaTimeZone, fullWeekDates]);
  return (
    <div>
      <button
        type="button"
        onClick={() => {
          setEditingEvent(null);
          openCreateEventModal({ date: selectedDate });
        }}
      >
        New Event
      </button>
      {occurrences.map((ev, i) => (
        <button key={`${ev.id}|${i}`} type="button" onClick={() => setSelectedEvent(ev)}>
          {ev.title}
        </button>
      ))}
      {selectedEvent && (
        <button
          type="button"
          onClick={() => {
            setEditingEvent(selectedEvent);
            setCreateEventModalOpen(true);
          }}
        >
          Edit
        </button>
      )}
      <EventFormModal
        open={createEventModalOpen}
        onOpenChange={(open) => {
          setCreateEventModalOpen(open);
          if (!open) setEditingEvent(null);
        }}
        editingEvent={editingEvent}
        prefill={createEventPrefill}
        selectedDate={selectedDate}
        ianaTimeZone={ianaTimeZone}
        calSettings={calSettings}
        holidayByDate={holidayByDate}
        rooms={rooms}
        callerTeams={callerTeams}
        isGuest={isGuest}
        onSaved={(targetDate) => setSelectedDate(targetDate)}
      />
    </div>
  );
}

export async function demoDesk(): Promise<Desk> {
  const demoFetch = createDemoFetchWithStore(new DemoStore(), { capabilities: MODULES });
  demoFetch.setActingUser(usersFixture.find((u) => u.email === 'alex@rantai.test')!.id);
  const sent: Sent[] = [];

  const call = (method: string, path: string, body?: unknown) =>
    demoFetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const desk: Desk = {
    // pointerEventsCheck off: it skips happy-dom's ancestor getComputedStyle walk, about 30 to 75 ms per test.
    user: userEvent.setup({ pointerEventsCheck: 0 }),
    sent,
    call,
    create: async (body) => {
      const res = await call('POST', '/v1/calendar/events', { title: TITLE, ...body });
      check(res.status === 201, `create answered ${res.status}`);
      return (await res.json()) as EventResponse;
    },
    mount: async (date, zone = UTC, options) => {
      useCalendarUiStore.setState({
        selectedDate: date,
        viewMode: 'week',
        primaryTimezone: zone,
        secondaryTimezone: 'none',
        layers: { personal: true, team: true, rooms: true },
        showNonWorkingDays: true,
        createEventModalOpen: false,
        createEventPrefill: null,
        focusEvent: null,
        viewedUserId: null,
      });
      const fetch = async (input: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        sent.push({ method: init?.method ?? 'GET', path: input, body });
        if (input === desk.hold && (init?.method ?? 'GET') === 'GET') return new Promise<Response>(() => {});
        return demoFetch(input, init);
      };
      const runtime = createAppRuntime(API_ONLY, null, {
        fetch,
        migrated: MODULES,
      });
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
            <TooltipProvider>
              {options?.full ? <CalendarModule /> : <SeriesEditHost />}
            </TooltipProvider>
          </SessionGate>
        </QueryClientProvider>
      );
      await screen.findByText(/^New event$/i);
      act(() => useCalendarUiStore.setState({ primaryTimezone: zone, selectedDate: date }));
    },
    starts: async () => {
      const rows = new Map<string, EventResponse>();
      const day = 86_400_000;
      const first = Date.parse('2026-11-30T00:00:00.000Z');
      for (const from of [first, first + 90 * day]) {
        const res = await call('GET', `/v1/calendar/events?fromAt=${new Date(from).toISOString()}&toAt=${new Date(from + 90 * day).toISOString()}`);
        for (const row of ((await res.json()) as { data: EventResponse[] }).data) {
          if (row.title === TITLE && row.cancelledAt === null) rows.set(`${row.id}|${row.startAt}`, row);
        }
      }
      return [...rows.values()].map((row) => (row.isAllDay ? row.startOn! : row.startAt)).sort();
    },
    patches: () => sent.filter((s) => s.method === 'PATCH'),
  };
  return desk;
}

function topDialog(): HTMLElement {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]');
  check(dialogs.length > 0, 'no dialog is open');
  return dialogs[dialogs.length - 1];
}

/** Opens the Edit form of the nth occurrence shown in the mounted week, once its series has loaded. */
export async function openEdit(desk: Desk, nth = 0) {
  await desk.user.click((await screen.findAllByText(TITLE))[nth]);
  await desk.user.click((await screen.findByText('Edit')).closest('button')!);
  await waitFor(() => check(document.querySelector('[role="dialog"]') !== null, 'no dialog opened'));
  await within(topDialog()).findByRole('combobox', { name: 'Repeat' });
  await within(topDialog()).findByText('Dates if you save for all events');
}

export async function choose(desk: Desk, combobox: string, option: string) {
  const trigger =
    topDialog().querySelector<HTMLElement>(`[role="combobox"][aria-label="${combobox}"]`) ??
    within(topDialog()).getByRole('combobox', { name: combobox });
  await desk.user.click(trigger);
  await desk.user.click(await screen.findByRole('option', { name: option }));
}

/** Replaces a number field in one step, as a paste does. */
export async function setNumber(desk: Desk, label: string, value: number) {
  const input = within(topDialog()).getByLabelText(label) as HTMLInputElement;
  await desk.user.tripleClick(input);
  await desk.user.keyboard(String(value));
  check(input.value === String(value), `${label} shows ${input.value}`);
}

export function weekday(name: string): HTMLElement {
  const group = topDialog().querySelector<HTMLElement>('[role="group"][aria-label="Repeat on weekdays"]');
  check(group !== null, 'no weekday group in the dialog');
  return within(group!).getByRole('button', { name });
}

export async function pickDate(desk: Desk, control: string, day: RegExp) {
  const trigger =
    topDialog().querySelector<HTMLElement>(`button[aria-label="${control}"]`) ??
    within(topDialog()).getByRole('button', { name: control });
  await desk.user.click(trigger);
  await waitFor(() => check(topDialog().querySelector('[role="grid"]') !== null, 'no calendar grid in the date picker'));
  const grid = topDialog().querySelector<HTMLElement>('[role="grid"]')!;
  const days = [...grid.querySelectorAll<HTMLButtonElement>('button[aria-label]')].filter((b) => day.test(b.getAttribute('aria-label') ?? ''));
  check(days.length > 0, `no day matching ${day} in the date picker`);
  await desk.user.click(days[days.length - 1]);
  await waitFor(() => check(topDialog().querySelector('[role="grid"]') === null, 'the date picker is still open'));
}

const SCOPES = { following: /This and following events/, all: /All events/ } as const;

/** Presses Save, reads what the dialog lists under `scope`, saves that scope and waits for the PATCH. */
export async function saveFor(desk: Desk, scope: keyof typeof SCOPES): Promise<{ dates: string[]; total: string; patch: Record<string, unknown> }> {
  await desk.user.click(within(topDialog()).getByText('Save Changes').closest('button')!);
  await waitFor(() => check(topDialog().querySelector('[role="group"][aria-label="Scope"]') !== null, 'no scope dialog'));
  const group = topDialog().querySelector<HTMLElement>('[role="group"][aria-label="Scope"]')!;
  const button = await within(group).findByRole('button', { name: SCOPES[scope] });
  await waitFor(() => check(!(button as HTMLButtonElement).disabled, 'the scope is off'));
  const list = document.getElementById(button.getAttribute('aria-describedby') ?? '')!;
  const dates = within(list).getAllByRole('listitem').map((li) => li.textContent ?? '');
  const total = list.querySelector('p')?.textContent ?? '';
  await desk.user.click(button);
  await waitFor(() => check(desk.patches().length === 1, 'no PATCH was sent'));
  await waitFor(() => check(document.querySelector('[role="dialog"]') === null, 'the form is still open'));
  return { dates, total, patch: desk.patches()[0].body! };
}
