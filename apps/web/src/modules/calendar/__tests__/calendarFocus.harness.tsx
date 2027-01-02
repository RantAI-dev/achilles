// Shared by the focus and viewed-user DOM tests: the Calendar behind a scripted /v1 server.
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { API_ONLY, envelope, ME } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { CalendarModule } from '../CalendarModule';

export const AT = '2026-12-01T00:00:00.000Z';
export const PERSON = '0193b2c4-0000-7000-8000-00000000c4a1';
export const GRACE = '0193b2c4-0000-7000-8000-00000000a1ce';

export type Handler = (req: { method: string; path: string; body: unknown }) => Response | Promise<Response>;
export interface Call {
  method: string;
  path: string;
  body: unknown;
  headers?: Headers;
}

/** One EventResponse row with the fields the views and the popover read. */
export function eventRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: '0193b2c4-0000-7000-8000-0000000000e1',
    title: 'Weekly product sync',
    description: '',
    location: '',
    layer: 'personal',
    color: 'emerald',
    isAllDay: false,
    startAt: '2026-12-15T10:00:00.000Z',
    endAt: '2026-12-15T11:00:00.000Z',
    startLocal: '2026-12-15T10:00:00',
    timeZone: 'UTC',
    durationMinutes: 60,
    startOn: null,
    endOn: null,
    organizerId: ME.user.id,
    organizerDisplayName: ME.user.displayName,
    roomId: null,
    teamId: null,
    attendees: [{ userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'accepted' }],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: null,
    agendaDocId: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

export interface MountOptions {
  /** Rows the list endpoint returns; the views draw only the rows inside the selected window. */
  events?: Record<string, unknown>[];
  /** Single-event answers by id; a `null` answers 404. */
  eventsById?: Record<string, Record<string, unknown> | null>;
  capabilities?: string[];
  handlers?: Record<string, Handler>;
  /** Held by tests that refetch a query with changed data while a dialog is open. */
  queryClient?: QueryClient;
  /** Rendered beside the module, inside the same session, e.g. a sidebar control. */
  aside?: ReactNode;
}

/** Mounts the Calendar with the caller and two other people in the directory, and no teams. */
export function mountCalendar(opts: MountOptions = {}) {
  const queryClient = opts.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls: Call[] = [];
  const me = {
    ...ME,
    organization: { ...ME.organization, role: 'owner' },
    capabilities: opts.capabilities ?? ['calendar', 'calendar.settings', 'calendar.events', 'contacts', 'teams', 'chat'],
  };
  const byId: Record<string, Handler> = {};
  for (const [id, row] of Object.entries(opts.eventsById ?? {})) {
    byId[`GET /v1/calendar/events/${id}`] = () =>
      row ? Response.json(row) : envelope(404, 'not_found');
  }
  const defaults: Record<string, Handler> = {
    'GET /v1/auth/me': () => Response.json(me),
    'GET /v1/calendar/settings': () =>
      Response.json({
        defaultTimeZone: 'UTC',
        weekStartsOn: 'monday',
        workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
        updatedAt: AT,
      }),
    'GET /v1/calendar/holidays': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/teams': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/contacts/directory': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [] },
          { id: GRACE, displayName: 'Grace Hopper', email: 'grace@test', role: 'member', managerId: null, teamIds: [] },
          { id: PERSON, displayName: 'Chris Morgan', email: 'chris@test', role: 'member', managerId: null, teamIds: [] },
        ],
        nextCursor: null,
      }),
    'GET /v1/calendar/events': () => Response.json({ data: opts.events ?? [], nextCursor: null }),
    'POST /v1/calendar/free-busy': () => Response.json({ data: [], nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
    ...byId,
  };
  const merged = { ...defaults, ...opts.handlers };
  const fetch = async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathOnly = input.split('?')[0];
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: input, body, headers: new Headers(init?.headers) });
    const handler = merged[`${method} ${pathOnly}`];
    return handler ? handler({ method, path: input, body }) : envelope(404, 'not_found');
  };
  const migrated = ['calendar', 'calendar.settings', 'contacts', 'teams', 'chat', ...(me.capabilities.includes('meetings') ? ['meetings'] : [])];
  const runtime = createAppRuntime(API_ONLY, null, { fetch, migrated });
  render(
    <QueryClientProvider client={queryClient}>
      <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/calendar', search: '' }}>
        <TooltipProvider>
          <CalendarModule />
          {opts.aside}
        </TooltipProvider>
      </SessionGate>
    </QueryClientProvider>
  );
  return { calls, queryClient };
}

/** Waits for the shell, then pins the primary zone to UTC so the fixture times read as written. */
export async function ready() {
  await screen.findByRole('button', { name: /New Event/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
}

export function resetCalendarStore(selectedDate: string) {
  useCalendarUiStore.setState({
    selectedDate,
    viewMode: 'week',
    primaryTimezone: 'UTC (GMT+0)',
    secondaryTimezone: 'none',
    layers: { personal: true, team: true, rooms: true },
    showNonWorkingDays: false,
    createEventModalOpen: false,
    createEventPrefill: null,
    focusEvent: null,
    viewedUserId: null,
  });
}
