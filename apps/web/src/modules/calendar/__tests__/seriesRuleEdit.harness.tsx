// The Calendar on the real demo handlers, so a save is judged by the rows the list returns after it.
// Occurrence rows carry `seriesId`, `recurrenceInstanceStart` and `rrule`, as the server sends them.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EventResponse } from '../../../api/clients/calendar';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import { DemoStore } from '../../../demo/store';
import { createDemoFetchWithStore } from '../../../demo/transport';
import type { TimezoneId } from '../../../lib/schedule';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { CalendarModule } from '../CalendarModule';

export const TITLE = 'Vendor contract review';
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
  /** Mounts the Calendar on the week of `date`, in the viewer's zone. */
  mount(date: string, zone?: TimezoneId): Promise<void>;
  /** The start of every live row of the series created here, across about six months, in order. */
  starts(): Promise<string[]>;
  patches(): Sent[];
  /** A GET of this path never answers, as while the series is still loading. */
  hold?: string;
}

export async function demoDesk(): Promise<Desk> {
  const demoFetch = createDemoFetchWithStore(new DemoStore(), { browserSession: false });
  const alex = usersFixture.find((u) => u.email === 'alex@rantai.test')!;
  const login = await demoFetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: alex.email, password: 'anything' }),
  });
  const cookie = login.headers.getSetCookie().find((l) => l.startsWith('achilles_session='))!.split(';')[0];
  const sent: Sent[] = [];

  const call = (method: string, path: string, body?: unknown) =>
    demoFetch(path, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const desk: Desk = {
    user: userEvent.setup(),
    sent,
    call,
    create: async (body) => {
      const res = await call('POST', '/v1/calendar/events', { title: TITLE, ...body });
      check(res.status === 201, `create answered ${res.status}`);
      return (await res.json()) as EventResponse;
    },
    mount: async (date, zone = UTC) => {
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
        return demoFetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), cookie } });
      };
      const runtime = createAppRuntime(API_ONLY, null, {
        fetch,
        migrated: ['calendar', 'calendar.settings', 'calendar.recurrence', 'contacts', 'teams', 'chat'],
      });
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
            <TooltipProvider>
              <CalendarModule />
            </TooltipProvider>
          </SessionGate>
        </QueryClientProvider>
      );
      await screen.findByRole('button', { name: /New Event/i });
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

/** Opens the Edit form of the nth occurrence shown in the mounted week, once its series has loaded. */
export async function openEdit(desk: Desk, nth = 0) {
  await desk.user.click((await screen.findAllByText(TITLE))[nth]);
  await desk.user.click(await screen.findByRole('button', { name: 'Edit' }));
  await screen.findByRole('combobox', { name: 'Repeat' });
  await screen.findByText('Dates if you save for all events');
}

export async function choose(desk: Desk, combobox: string, option: string) {
  await desk.user.click(screen.getByRole('combobox', { name: combobox }));
  await desk.user.click(await screen.findByRole('option', { name: option }));
}

/** Replaces a number field in one step, as a paste does. */
export async function setNumber(desk: Desk, label: string, value: number) {
  const input = screen.getByLabelText(label) as HTMLInputElement;
  await desk.user.tripleClick(input);
  await desk.user.keyboard(String(value));
  check(input.value === String(value), `${label} shows ${input.value}`);
}

export function weekday(name: string): HTMLElement {
  return within(screen.getByRole('group', { name: 'Repeat on weekdays' })).getByRole('button', { name });
}

export async function pickDate(desk: Desk, control: string, day: RegExp) {
  await desk.user.click(screen.getByRole('button', { name: control }));
  const days = await screen.findAllByRole('button', { name: day });
  await desk.user.click(days[days.length - 1]);
}

const SCOPES = { following: /This and following events/, all: /All events/ } as const;

/** Presses Save, reads what the dialog lists under `scope`, saves that scope and waits for the PATCH. */
export async function saveFor(desk: Desk, scope: keyof typeof SCOPES): Promise<{ dates: string[]; total: string; patch: Record<string, unknown> }> {
  await desk.user.click(screen.getByRole('button', { name: 'Save Changes' }));
  const button = await screen.findByRole('button', { name: SCOPES[scope] });
  await waitFor(() => check(!(button as HTMLButtonElement).disabled, 'the scope is off'));
  const list = document.getElementById(button.getAttribute('aria-describedby') ?? '')!;
  const dates = within(list).getAllByRole('listitem').map((li) => li.textContent ?? '');
  const total = list.querySelector('p')?.textContent ?? '';
  await desk.user.click(button);
  await waitFor(() => check(desk.patches().length === 1, 'no PATCH was sent'));
  await waitFor(() => check(screen.queryByRole('button', { name: 'Save Changes' }) === null, 'the form is still open'));
  return { dates, total, patch: desk.patches()[0].body! };
}
