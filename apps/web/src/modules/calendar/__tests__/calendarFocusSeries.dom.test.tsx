import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { addDays } from '../../../lib/schedule';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { GRACE, eventRow, mountCalendar, ready, resetCalendarStore } from './calendarFocus.harness';
import { envelope, tick } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { pickCalendarView } from './pickCalendarView';
import { openAllHours } from './openAllHours';

// These tests read the full 24-hour grid.
beforeEach(openAllHours);

const SYNC = '0193b2c4-0000-7000-8000-0000000000e1';
const STANDUP = '0193b2c4-0000-7000-8000-0000000000d1';

beforeEach(() => resetCalendarStore('2026-12-21'));

afterEach(async () => {
  setSystemTime();
  cleanup();
  await tick(10);
});

/** The popover of an event the caller organizes shows an Edit button; no other view does. */
function popoverOpen() {
  return screen.findByRole('button', { name: 'Edit' }, { timeout: 4000 });
}

const EXC_1 = '0193b2c4-0000-7000-8000-0000000000c1';
const EXC_2 = '0193b2c4-0000-7000-8000-0000000000c2';
const EXC_3 = '0193b2c4-0000-7000-8000-0000000000c3';
const EXC_MOVED = '0193b2c4-0000-7000-8000-0000000000c5';
const CANCELLED_AT = '2026-12-15T12:00:00.000Z';

/** The list handler the server runs: only rows overlapping the requested window. */
function windowHandler(rows: Record<string, unknown>[], gate?: Promise<void>) {
  return async (req: { method: string; path: string; body: unknown }) => {
    if (gate) await gate;
    const query = new URLSearchParams(req.path.split('?')[1] ?? '');
    const fromAt = query.get('fromAt') ?? '';
    const toAt = query.get('toAt') ?? '';
    const data = rows.filter((r) => String(r.startAt) < toAt && String(r.endAt) > fromAt);
    return Response.json({ data, nextCursor: null });
  };
}

function occurrenceRow(date: string, over: Record<string, unknown> = {}) {
  return eventRow({
    id: STANDUP,
    title: 'Weekly standup',
    rrule: 'FREQ=WEEKLY;BYDAY=WE',
    seriesId: STANDUP,
    startAt: `${date}T10:00:00.000Z`,
    endAt: `${date}T11:00:00.000Z`,
    startLocal: `${date}T10:00:00`,
    recurrenceInstanceStart: `${date}T10:00:00.000Z`,
    cancelledAt: null,
    cancelledById: null,
    cancelledByDisplayName: null,
    ...over,
  });
}

/** A cancelled single occurrence: its own exception row at the occurrence's slot. */
function tombstoneRow(id: string, date: string, over: Record<string, unknown> = {}) {
  return eventRow({
    id,
    title: 'Weekly standup',
    rrule: null,
    seriesId: STANDUP,
    startAt: `${date}T10:00:00.000Z`,
    endAt: `${date}T11:00:00.000Z`,
    startLocal: `${date}T10:00:00`,
    recurrenceInstanceStart: `${date}T10:00:00.000Z`,
    cancelledAt: CANCELLED_AT,
    cancelledById: GRACE,
    cancelledByDisplayName: 'Grace Hopper',
    ...over,
  });
}

function wednesdayMaster(startDate: string, over: Record<string, unknown> = {}) {
  return eventRow({
    id: STANDUP,
    title: 'Weekly standup',
    rrule: 'FREQ=WEEKLY;BYDAY=WE',
    seriesId: null,
    startAt: `${startDate}T10:00:00.000Z`,
    endAt: `${startDate}T11:00:00.000Z`,
    startLocal: `${startDate}T10:00:00`,
    recurrenceInstanceStart: null,
    ...over,
  });
}

describe('calendar focus series resolution', () => {
  it('moves to a next occurrence weeks past the loaded week', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const rule = 'FREQ=WEEKLY;INTERVAL=4;BYDAY=WE';
    const master = wednesdayMaster('2026-11-25', { rrule: rule });
    const rows = [
      occurrenceRow('2026-12-23', { rrule: rule }),
      occurrenceRow('2027-01-20', { rrule: rule }),
    ];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-23');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('skips a cancelled next occurrence and opens the following one', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const rows = [tombstoneRow(EXC_1, '2026-12-16'), occurrenceRow('2026-12-23')];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-23');
    expectAbsent(screen.queryByText(/Cancelled by/));
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('opens a moved occurrence at its new time', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const moved = tombstoneRow(EXC_MOVED, '2026-12-16', {
      startAt: '2026-12-17T14:00:00.000Z',
      endAt: '2026-12-17T15:00:00.000Z',
      startLocal: '2026-12-17T14:00:00',
      cancelledAt: null,
      cancelledById: null,
      cancelledByDisplayName: null,
    });
    const rows = [moved, occurrenceRow('2026-12-23')];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-17');
  });

  it('opens the last occurrence when the series is over', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const rule = 'FREQ=WEEKLY;BYDAY=WE;COUNT=3';
    const master = wednesdayMaster('2026-11-25', { rrule: rule });
    const rows = [
      occurrenceRow('2026-11-25', { rrule: rule }),
      occurrenceRow('2026-12-02', { rrule: rule }),
      occurrenceRow('2026-12-09', { rrule: rule }),
    ];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-09');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('opens the last occurrence when all of the series is cancelled', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const rule = 'FREQ=WEEKLY;BYDAY=WE;COUNT=2';
    const master = wednesdayMaster('2026-12-02', { rrule: rule });
    const rows = [
      tombstoneRow(EXC_1, '2026-12-02', { cancelledAt: '2026-12-10T12:00:00.000Z' }),
      tombstoneRow(EXC_2, '2026-12-09', { cancelledAt: '2026-12-10T12:00:00.000Z' }),
    ];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await screen.findByText('Cancelled by Grace Hopper on Thu, Dec 10', {}, { timeout: 4000 })).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-09');
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('opens exactly the named cancelled occurrence when parentId is set', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const named = tombstoneRow(EXC_1, '2026-12-16');
    const rows = [named, occurrenceRow('2026-12-23')];
    mountCalendar({
      eventsById: { [EXC_1]: named, [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(EXC_1, STANDUP));

    expect(await screen.findByText('Cancelled by Grace Hopper on Tue, Dec 15', {}, { timeout: 4000 })).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-16');
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
  });

  it('skips cancelled occurrences in month view to the next month', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const rows = [
      tombstoneRow(EXC_1, '2026-12-16'),
      tombstoneRow(EXC_2, '2026-12-23'),
      tombstoneRow(EXC_3, '2026-12-30'),
      occurrenceRow('2027-01-06'),
    ];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();
    act(() => useCalendarUiStore.setState({ viewMode: 'month' }));

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2027-01-06');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('opens a moved occurrence that moved from a past slot onto a later day', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-02');
    const rows = [
      tombstoneRow(EXC_1, '2026-12-16'),
      tombstoneRow(EXC_MOVED, '2026-12-09', {
        startAt: '2026-12-18T14:00:00.000Z',
        endAt: '2026-12-18T15:00:00.000Z',
        startLocal: '2026-12-18T14:00:00',
        cancelledAt: null,
        cancelledById: null,
        cancelledByDisplayName: null,
      }),
      occurrenceRow('2026-12-23'),
    ];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-18');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('does not open a moved occurrence that moved to an earlier day', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const moved = tombstoneRow(EXC_MOVED, '2026-12-16', {
      startAt: '2026-12-14T10:00:00.000Z',
      endAt: '2026-12-14T11:00:00.000Z',
      startLocal: '2026-12-14T10:00:00',
      cancelledAt: null,
      cancelledById: null,
      cancelledByDisplayName: null,
    });
    const rows = [moved, occurrenceRow('2026-12-23')];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-23');
  });

  it('opens an occurrence earlier today that has already ended', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const earlier = occurrenceRow('2026-12-16', {
      startAt: '2026-12-16T08:00:00.000Z',
      endAt: '2026-12-16T08:30:00.000Z',
      startLocal: '2026-12-16T08:00:00',
      recurrenceInstanceStart: '2026-12-16T08:00:00.000Z',
    });
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler([earlier]) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-16');
  });

  it('opens the first occurrence past the search when every occurrence in it is cancelled', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    // Every Wednesday the search covers is cancelled; the one after it is not.
    const cancelled = Array.from({ length: 53 }, (_, i) =>
      tombstoneRow(`0193b2c4-0000-7000-8000-${String(0x100 + i).padStart(12, '0')}`, addDays('2026-12-16', i * 7))
    );
    const rows = [...cancelled, occurrenceRow('2027-12-22')];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2027-12-22');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('drops the focus when the user changes the view mode while a series resolves', async () => {
    const user = userEvent.setup();
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const rows = [occurrenceRow('2026-12-23')];
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const { calls } = mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows, gate) },
    });
    await ready();
    const listCalls = () => calls.filter((c) => c.path.split('?')[0] === '/v1/calendar/events').length;
    const listsBefore = listCalls();
    const dateBefore = useCalendarUiStore.getState().selectedDate;

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));
    // The search's list request is in flight, held by the gate.
    await waitFor(() => expect(listCalls()).toBeGreaterThan(listsBefore));

    await pickCalendarView(user, 'Month');
    await waitFor(() => expect(useCalendarUiStore.getState().focusEvent).toBeNull(), { timeout: 4000 });
    releaseGate();
    await tick(50);

    expect(useCalendarUiStore.getState().selectedDate).toBe(dateBefore);
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
  });

  it('drops the focus when the user navigates while it resolves', async () => {
    const user = userEvent.setup();
    const sync = eventRow({ id: SYNC, title: 'Weekly product sync' });
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    mountCalendar({
      eventsById: { [SYNC]: sync },
      handlers: { 'GET /v1/calendar/events': windowHandler([sync], gate) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(SYNC, null));
    await waitFor(() => expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-15'));

    await user.click(screen.getByRole('button', { name: 'Next period' }));
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-22');

    await waitFor(() => expect(useCalendarUiStore.getState().focusEvent).toBeNull(), { timeout: 4000 });
    releaseGate();
    await tick(50);

    act(() => useCalendarUiStore.getState().setSelectedDate('2026-12-15'));
    await tick(50);
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('drops the focus when the user navigates before the event has loaded', async () => {
    const user = userEvent.setup();
    const sync = eventRow({ id: SYNC, title: 'Weekly product sync' });
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    mountCalendar({
      events: [sync],
      handlers: {
        [`GET /v1/calendar/events/${SYNC}`]: async () => {
          await gate;
          return Response.json(sync);
        },
      },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(SYNC, null));
    await user.click(screen.getByRole('button', { name: 'Next period' }));
    releaseGate();
    await tick(50);

    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-28');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
  });

  it('opens what today has loaded when the search request fails', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const master = wednesdayMaster('2026-12-16');
    const inWindow = windowHandler([occurrenceRow('2026-12-16')]);
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: {
        // Only the search asks for more than the weeks around the view.
        'GET /v1/calendar/events': (req) => {
          const query = new URLSearchParams(req.path.split('?')[1] ?? '');
          const days = (Date.parse(query.get('toAt') ?? '') - Date.parse(query.get('fromAt') ?? '')) / 86_400_000;
          return days > 60 ? envelope(400, 'invalid') : inWindow(req);
        },
      },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-16');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
  });

  it('opens the last occurrence of an ended series on the day it was moved to', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const rule = 'FREQ=WEEKLY;BYDAY=WE;COUNT=2';
    const master = wednesdayMaster('2026-12-02', { rrule: rule });
    const moved = tombstoneRow(EXC_MOVED, '2026-12-09', {
      startAt: '2026-12-15T14:00:00.000Z',
      endAt: '2026-12-15T15:00:00.000Z',
      startLocal: '2026-12-15T14:00:00',
      cancelledAt: null,
      cancelledById: null,
      cancelledByDisplayName: null,
    });
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler([occurrenceRow('2026-12-02', { rrule: rule }), moved]) },
    });
    await ready();
    act(() => useCalendarUiStore.setState({ viewMode: 'day' }));

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-15');
  });

  it('opens the next occurrence of a series that meets every two years', async () => {
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    const rule = 'FREQ=YEARLY;INTERVAL=2';
    const master = wednesdayMaster('2026-12-13', { rrule: rule });
    const rows = [occurrenceRow('2026-12-13', { rrule: rule }), occurrenceRow('2028-12-13', { rrule: rule })];
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2028-12-13');
  });

  it('opens the next 29 February of a yearly series', async () => {
    setSystemTime(new Date('2028-03-10T09:00:00.000Z'));
    const master = wednesdayMaster('2024-02-29', { rrule: 'FREQ=YEARLY' });
    const rows = ['2024-02-29', '2028-02-29', '2032-02-29'].map((day) => occurrenceRow(day, { rrule: 'FREQ=YEARLY' }));
    mountCalendar({
      eventsById: { [STANDUP]: master },
      handlers: { 'GET /v1/calendar/events': windowHandler(rows) },
    });
    await ready();

    act(() => useCalendarUiStore.getState().focusCalendarEvent(STANDUP, null));

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2032-02-29');
  });

  it('opens a focus that was set before the Calendar mounted', async () => {
    const sync = eventRow({ id: SYNC, title: 'Weekly product sync' });
    useCalendarUiStore.getState().focusCalendarEvent(SYNC, null);
    mountCalendar({ events: [sync], eventsById: { [SYNC]: sync } });
    await ready();

    expect(await popoverOpen()).toBeTruthy();
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-15');
  });

  it('drops a focus when another date was picked before the Calendar mounted', async () => {
    const sync = eventRow({ id: SYNC, title: 'Weekly product sync' });
    useCalendarUiStore.getState().focusCalendarEvent(SYNC, null);
    useCalendarUiStore.getState().setSelectedDate('2026-12-28');
    mountCalendar({ events: [sync], eventsById: { [SYNC]: sync } });
    await ready();
    await tick(50);

    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-28');
    expect(useCalendarUiStore.getState().focusEvent).toBeNull();
    expectAbsent(screen.queryByRole('button', { name: 'Edit' }));
  });
});
