// Layout stubs and fixtures shared by the full-day grid tests. happy-dom has no layout, so the
// calendar scrollers and the all-day row keep their own scroll positions and report fixed sizes.
import type { ReactNode } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import { ME } from '../../../auth/__tests__/fakeServer';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { eventRow, mountCalendar, ready, resetCalendarStore, type Handler } from './calendarFocus.harness';

export const AT = '2026-12-01T00:00:00.000Z';
export const ROOM_ID = '0193b2c4-0000-7000-8000-000000000201';
export const ROOM_TWO_ID = '0193b2c4-0000-7000-8000-000000000202';
export const GRACE_ID = '0193b2c4-0000-7000-8000-0000000000a1';
export const TEAM_ID = '0193b2c4-0000-7000-8000-000000000101';

// The largest scroll a view accepts, keyed by its data-calendar-scroll name: the browser clamps
// a request to the scrollable range, and a test sets this to reproduce that.
export const scrollMax: Record<string, number> = {};

// The sticky header's height in px. An all-day row adds to it once its events load.
export const stickyHeader = { px: 50 };

// happy-dom has no layout, so the calendar scrollers carry stubbed metrics: each
// [data-calendar-scroll] element and each all-day row keeps its own scrollTop/scrollLeft, the
// viewport is 600px tall and 900px wide, and the sticky header is 50px tall.
const scrollValues = new WeakMap<HTMLElement, { top: number; left: number }>();
const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

function isScrollArea(el: unknown): el is HTMLElement {
  return el instanceof HTMLElement && (el.hasAttribute('data-calendar-scroll') || el.hasAttribute('data-allday-row'));
}

function clampFor(el: HTMLElement, value: number): number {
  const limit = scrollMax[el.getAttribute('data-calendar-scroll') ?? ''] ?? Infinity;
  return Math.min(Math.max(0, Number(value) || 0), limit);
}

export function installLayoutStubs() {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  for (const key of ['scrollTop', 'scrollLeft', 'clientHeight', 'offsetHeight', 'clientWidth', 'offsetWidth']) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
  }
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isScrollArea(this) ? (scrollValues.get(this)?.top ?? 0) : 0;
    },
    set(this: HTMLElement, value: number) {
      if (!isScrollArea(this)) return;
      const entry = scrollValues.get(this) ?? { top: 0, left: 0 };
      entry.top = clampFor(this, value);
      scrollValues.set(this, entry);
    },
  });
  Object.defineProperty(proto, 'scrollLeft', {
    configurable: true,
    get(this: HTMLElement) {
      return isScrollArea(this) ? (scrollValues.get(this)?.left ?? 0) : 0;
    },
    set(this: HTMLElement, value: number) {
      if (!isScrollArea(this)) return;
      const entry = scrollValues.get(this) ?? { top: 0, left: 0 };
      entry.left = clampFor(this, value);
      scrollValues.set(this, entry);
    },
  });
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-calendar-scroll') ? 600 : 0;
    },
  });
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-calendar-scroll') ? 900 : 0;
    },
  });
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-sticky-header')) return stickyHeader.px;
      return this.hasAttribute('data-calendar-scroll') ? 600 : 0;
    },
  });
  Object.defineProperty(proto, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-grid-hour')) return 92;
      return this.hasAttribute('data-calendar-scroll') ? 900 : 0;
    },
  });
}

export function restoreLayoutStubs() {
  for (const [key, desc] of savedDescriptors) {
    if (desc) Object.defineProperty(HTMLElement.prototype, key, desc);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
  }
  savedDescriptors.clear();
  for (const key of Object.keys(scrollMax)) delete scrollMax[key];
  stickyHeader.px = 50;
}

export function settingsHandler(start: string, end: string): Handler {
  return () =>
    Response.json({
      defaultTimeZone: 'UTC',
      weekStartsOn: 'monday',
      workingHours: { days: [1, 2, 3, 4, 5], start, end },
      updatedAt: AT,
    });
}

/** Settings that wait for `open()`, so a test can change the working hours after the grid opened. */
export function deferredSettings(start: string, end: string) {
  const gate = deferred();
  const handler: Handler = async () => {
    await gate.promise;
    return Response.json({
      defaultTimeZone: 'UTC',
      weekStartsOn: 'monday',
      workingHours: { days: [1, 2, 3, 4, 5], start, end },
      updatedAt: AT,
    });
  };
  return { handler, open: gate.open };
}

export function deferred() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function timedEvent(id: string, title: string, startAt: string, endAt: string) {
  return eventRow({
    id,
    title,
    startAt,
    endAt,
    startLocal: startAt.slice(0, 19),
    durationMinutes: Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60000),
  });
}

export async function mountView(
  viewMode: 'day' | 'week' | 'rooms',
  dateIso: string,
  opts: {
    events?: Record<string, unknown>[];
    handlers?: Record<string, Handler>;
    eventsById?: Record<string, Record<string, unknown> | null>;
    aside?: ReactNode;
    capabilities?: string[];
    queryClient?: QueryClient;
  } = {}
) {
  resetCalendarStore(dateIso);
  act(() => useCalendarUiStore.setState({ viewMode }));
  const mounted = mountCalendar({
    events: opts.events ?? [],
    handlers: opts.handlers,
    eventsById: opts.eventsById,
    aside: opts.aside,
    capabilities: opts.capabilities,
    queryClient: opts.queryClient,
  });
  await ready();
  return mounted;
}

export function scroller(view: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-calendar-scroll="${view}"]`);
  if (!el) throw new Error(`no ${view} scroller`);
  return el;
}

export function cardByTitle(title: string): HTMLElement {
  const node = screen.getByText(title);
  const button = node.closest('button');
  if (!button) throw new Error(`card ${title} is not a button`);
  return button as HTMLElement;
}

export function roomRow(over: Record<string, unknown> = {}) {
  return {
    id: ROOM_ID,
    name: 'Boardroom',
    capacity: 8,
    floor: '3F',
    equipment: ['TV'],
    color: 'amber',
    isApprovalRequired: false,
    notes: '',
    archivedAt: null,
    coverMediaId: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

export function bookingEntry(over: Record<string, unknown>) {
  return {
    roomId: ROOM_ID,
    eventId: 'ev-room-1',
    title: 'Booking',
    bookedById: GRACE_ID,
    bookedByDisplayName: 'Grace Hopper',
    ...over,
  };
}

export function roomsHandlers(timeline: Record<string, unknown>[], rooms: Record<string, unknown>[] = [roomRow()]) {
  return {
    'GET /v1/calendar/rooms': () => Response.json({ data: rooms, nextCursor: null }),
    'GET /v1/calendar/rooms/timeline': () => Response.json({ data: timeline, nextCursor: null }),
  };
}

function teamRow() {
  return {
    id: TEAM_ID,
    handle: 'core',
    name: 'Core Platform',
    description: '',
    leadId: ME.user.id,
    autoSpace: false,
    defaultSpaceId: null,
    memberCount: 2,
    createdAt: AT,
    updatedAt: AT,
  };
}

/** Grace is a teammate, so her busy rows from free-busy draw on the day and week grids. */
export function teamBusyHandlers(busy: Record<string, unknown>[]): Record<string, Handler> {
  return {
    'GET /v1/teams': () => Response.json({ data: [teamRow()], nextCursor: null }),
    'GET /v1/contacts/directory': () =>
      Response.json({
        data: [
          { id: ME.user.id, displayName: ME.user.displayName, email: ME.user.email, role: 'owner', managerId: null, teamIds: [TEAM_ID] },
          { id: GRACE_ID, displayName: 'Grace Hopper', email: 'grace@test', role: 'member', managerId: null, teamIds: [TEAM_ID] },
        ],
        nextCursor: null,
      }),
    'POST /v1/calendar/free-busy': () =>
      Response.json({ data: [{ userId: GRACE_ID, visibility: 'free_busy', busy }], nextCursor: null }),
  };
}

export function busyRow(startAt: string, endAt: string) {
  return { startAt, endAt, showAs: 'busy', ownerId: GRACE_ID, ownerDisplayName: 'Grace Hopper' };
}

export function stubRect(el: HTMLElement, top: number, bottom: number) {
  el.getBoundingClientRect = () =>
    ({
      top,
      bottom,
      left: 0,
      right: 100,
      width: 100,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
}

/** The day grid's container and sticky header at fixed screen positions: 0-600 and 0-50. */
export function stubViewport() {
  const container = scroller('day');
  stubRect(container, 0, 600);
  const header = container.querySelector<HTMLElement>('[data-sticky-header]');
  if (header) stubRect(header, 0, 50);
  return container;
}
