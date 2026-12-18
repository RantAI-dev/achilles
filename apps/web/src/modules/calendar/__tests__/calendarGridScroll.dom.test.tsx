// Scrolling a calendar grid: what a focus keeps, what the browser's own clamp does not change,
// the focus that scrolls a card into view, and the all-day row that scrolls on its own.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { eventRow } from './calendarFocus.harness';
import {
  cardByTitle,
  deferred,
  deferredSettings,
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  roomRow,
  scroller,
  scrollMax,
  sleep,
  stickyHeader,
  stubRect,
  stubViewport,
  timedEvent,
} from './calendarFullDay.harness';
import { openAllHours } from './openAllHours';

// These tests read the full 24-hour grid.
beforeEach(openAllHours);

beforeEach(() => {
  installLayoutStubs();
});

afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

describe('opening scroll and the position it keeps', () => {
  it('keeps the position the browser allowed, not the one it was asked for', async () => {
    // The rooms grid asks for 828 (09:00) but the browser stops at 728; that is not a user scroll.
    scrollMax.rooms = 728;
    const rooms = deferred();
    const settings = deferredSettings('07:00', '17:00');
    await mountView('rooms', '2026-12-15', {
      handlers: {
        'GET /v1/calendar/settings': settings.handler,
        'GET /v1/calendar/rooms': async () => {
          await rooms.promise;
          return Response.json({ data: [roomRow()], nextCursor: null });
        },
        'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
      },
    });
    rooms.open();
    await screen.findByText('Boardroom');
    await waitFor(() => expect(scroller('rooms').scrollLeft).toBe(728));
    act(() => {
      fireEvent.scroll(scroller('rooms'));
    });
    settings.open();
    // 07:00 at 92px an hour: late settings still move the grid, because nobody scrolled.
    await waitFor(() => expect(scroller('rooms').scrollLeft).toBe(644));
  });

  it('keeps a card that a notification scrolled to when late settings arrive', async () => {
    const settings = deferredSettings('08:30', '17:30');
    const ev = timedEvent('ev-focus', 'Focus target', '2026-12-15T20:00:00.000Z', '2026-12-15T21:00:00.000Z');
    await mountView('day', '2026-12-15', {
      events: [ev],
      eventsById: { 'ev-focus': ev },
      handlers: { 'GET /v1/calendar/settings': settings.handler },
    });
    await screen.findByText('Focus target');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    stubRect(cardByTitle('Focus target'), 800, 868);
    act(() => useCalendarUiStore.getState().focusCalendarEvent('ev-focus', null));
    await waitFor(() => expect(container.scrollTop).toBe(916));
    settings.open();
    await waitFor(() => expect(document.querySelector('[data-outside-hours-band]')).toBeTruthy());
    await sleep(50);
    expect(container.scrollTop).toBe(916);
  });
});

describe('focus scrolls only a card that is not fully visible', () => {
  it('scrolls a focus-opened card that shows only 2px of itself', async () => {
    const ev = timedEvent('ev-edge', 'Edge card', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z');
    await mountView('day', '2026-12-15', { events: [ev], eventsById: { 'ev-edge': ev } });
    await screen.findByText('Edge card');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    // Screen 598-666 with the visible area ending at 600: 66px more scroll brings the card in.
    stubRect(cardByTitle('Edge card'), 598, 666);
    act(() => useCalendarUiStore.getState().focusCalendarEvent('ev-edge', null));
    await waitFor(() => expect(container.scrollTop).toBe(714));
  });

  it('does not move the grid for a focus on a card that is already fully visible', async () => {
    const ev = timedEvent('ev-seen', 'Seen card', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z');
    await mountView('day', '2026-12-15', { events: [ev], eventsById: { 'ev-seen': ev } });
    await screen.findByText('Seen card');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    stubRect(cardByTitle('Seen card'), 200, 268);
    act(() => useCalendarUiStore.getState().focusCalendarEvent('ev-seen', null));
    await sleep(50);
    expect(container.scrollTop).toBe(648);
  });
});

describe('the all-day row scrolls its own chips', () => {
  it('scrolls an all-day row to a focus-opened chip, and leaves the grid where it is', async () => {
    const allDay = eventRow({
      id: 'ev-allday',
      title: 'Holiday prep',
      isAllDay: true,
      startOn: '2026-12-15',
      endOn: '2026-12-15',
      startAt: '2026-12-15T00:00:00.000Z',
      endAt: '2026-12-16T00:00:00.000Z',
      startLocal: null,
      timeZone: null,
      durationMinutes: null,
    });
    await mountView('day', '2026-12-15', { events: [allDay], eventsById: { 'ev-allday': allDay } });
    await screen.findByText('Holiday prep');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    const row = document.querySelector<HTMLElement>('[data-allday-row]');
    const chip = document.querySelector<HTMLElement>('[data-popover-key="day-allday-ev-allday"]');
    expect(row).toBeTruthy();
    expect(chip).toBeTruthy();
    // The row shows 0-40 on screen; the chip sits 20px below its bottom edge.
    stubRect(row!, 0, 40);
    stubRect(chip!, 60, 80);
    act(() => useCalendarUiStore.getState().focusCalendarEvent('ev-allday', null));
    await waitFor(() => expect(row!.scrollTop).toBe(40));
    expect(container.scrollTop).toBe(648);
  });
});

describe('a sticky header that grows', () => {
  it('re-opens at working hours when the header grows and the user has not scrolled', async () => {
    await mountView('day', '2026-12-15');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    // The browser moved the grid when the header grew; no user scroll and no scroll event happened.
    container.scrollTop = 690;
    stickyHeader.px = 90;
    act(() => useCalendarUiStore.setState({ showNonWorkingDays: true }));
    await waitFor(() => expect(container.scrollTop).toBe(648));
  });
});

describe('overflow anchoring', () => {
  it('stops browser scroll anchoring on the day grid', async () => {
    await mountView('day', '2026-12-15');
    expect(scroller('day').className).toContain('[overflow-anchor:none]');
  });

  it('stops browser scroll anchoring on the week grid', async () => {
    await mountView('week', '2026-12-15');
    expect(scroller('week').className).toContain('[overflow-anchor:none]');
  });

  it('stops browser scroll anchoring on the rooms grid', async () => {
    await mountView('rooms', '2026-12-15', {
      handlers: {
        'GET /v1/calendar/rooms': () => Response.json({ data: [roomRow()], nextCursor: null }),
        'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
      },
    });
    await screen.findByText('Boardroom');
    expect(scroller('rooms').className).toContain('[overflow-anchor:none]');
  });
});
