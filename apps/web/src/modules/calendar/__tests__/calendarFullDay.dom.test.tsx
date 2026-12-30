// The day, week and rooms grids cover the whole day (00:00-24:00), open scrolled to the
// working hours, and draw every event at its own wall-clock time in the viewer's zone.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { eventRow } from './calendarFocus.harness';
import { useEventFormTimes } from '../useEventFormTimes';
import {
  bookingEntry,
  cardByTitle,
  deferredSettings,
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  roomRow,
  roomsHandlers,
  scroller,
  settingsHandler,
  sleep,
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
  setSystemTime();
});

describe('full-day grids draw events at their own time', () => {
  it('places a 20:00 event at 1442px and a 06:00 event at 434px, full width', async () => {
    await mountView('day', '2026-12-15', {
      events: [
        timedEvent('ev-late', 'Late review', '2026-12-15T20:00:00.000Z', '2026-12-15T21:00:00.000Z'),
        timedEvent('ev-early', 'Early rounds', '2026-12-15T06:00:00.000Z', '2026-12-15T07:00:00.000Z'),
        timedEvent('ev-evening', 'Evening sync', '2026-12-15T17:30:00.000Z', '2026-12-15T18:30:00.000Z'),
        timedEvent('ev-morning', 'Morning sync', '2026-12-15T09:00:00.000Z', '2026-12-15T10:00:00.000Z'),
      ],
    });
    const late = cardByTitle(await screen.findByText('Late review').then(() => 'Late review'));
    expect(late.style.top).toBe('1442px');
    expect(late.style.height).toBe('68px');
    expect(late.style.width).toBe('calc(100% - 7px)');
    const early = cardByTitle('Early rounds');
    expect(early.style.top).toBe('434px');
    expect(early.style.width).toBe('calc(100% - 7px)');
  });

  it('draws a 09:00 Jakarta event at 02:00 (146px) for a UTC viewer', async () => {
    await mountView('day', '2026-12-15', {
      events: [timedEvent('ev-jkt', 'Jakarta standup', '2026-12-15T02:00:00.000Z', '2026-12-15T03:00:00.000Z')],
    });
    const card = cardByTitle(await screen.findByText('Jakarta standup').then(() => 'Jakarta standup'));
    expect(card.style.top).toBe('146px');
  });

  it('draws an overnight event on both days with the real range label and no 26:00', async () => {
    await mountView('day', '2026-12-15', {
      events: [timedEvent('ev-night', 'Night deploy', '2026-12-15T22:00:00.000Z', '2026-12-16T02:00:00.000Z')],
    });
    const first = cardByTitle(await screen.findByText('Night deploy').then(() => 'Night deploy'));
    expect(first.style.top).toBe('1586px');
    expect(first.textContent).toContain('22:00–02:00');
    expect(first.textContent).not.toContain('26:00');

    act(() => useCalendarUiStore.setState({ selectedDate: '2026-12-16' }));
    const continuation = cardByTitle(await screen.findByText('Night deploy').then(() => 'Night deploy'));
    expect(continuation.style.top).toBe('2px');
    expect(continuation.textContent).toContain('22:00–02:00');
    expect(continuation.getAttribute('aria-label') ?? '').toContain('started earlier');
    expect(continuation.getAttribute('aria-label') ?? '').toContain('Tue, Dec 15');
  });

  it('opens one popover from a continuation segment and shows 22:00–02:00 with the end date', async () => {
    const night = timedEvent('ev-night', 'Night deploy', '2026-12-17T22:00:00.000Z', '2026-12-18T02:00:00.000Z');
    await mountView('week', '2026-12-15', { events: [night] });
    await screen.findAllByText('Night deploy');
    const cards = [...screen.getAllByText('Night deploy')].map((n) => n.closest('button') as HTMLElement);
    expect(cards).toHaveLength(2);
    const user = userEvent.setup();
    await user.click(cards[1]);
    // The first day's card shows the range too, so look for the one in the popover.
    await waitFor(() =>
      expect(screen.getAllByText('22:00–02:00', { exact: false }).some((node) => !node.closest('button'))).toBe(true)
    );
    const expanded = [...document.querySelectorAll('[data-popover-key]')].filter(
      (el) => el.getAttribute('aria-expanded') === 'true'
    );
    expect(expanded).toHaveLength(1);
    expect(document.body.textContent).toContain('Fri, Dec 18');
  });
});

describe('working-hours bands and the now line', () => {
  it('shades hours outside 08:30-17:30 with fractional edges that do not catch clicks', async () => {
    await mountView('day', '2026-12-15', {
      handlers: { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') },
    });
    await screen.findByRole('button', { name: /at 00:00$/ });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBe(2));
    const bands = [...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')];
    expect(bands[0].style.height).toBe('612px');
    expect(bands[1].style.top).toBe('1260px');
    expect(bands[1].style.height).toBe('468px');
    expect(bands[0].getAttribute('aria-hidden')).toBe('true');
    expect(bands[0].className).toContain('pointer-events-none');
  });

  it('draws no band when working hours are 0-24', async () => {
    await mountView('day', '2026-12-15', {
      handlers: { 'GET /v1/calendar/settings': settingsHandler('00:00', '24:00') },
    });
    const zeroSlot = await screen.findByRole('button', { name: /at 00:00$/ });
    await waitFor(() => expect(zeroSlot.tabIndex).toBe(0));
    expect(document.querySelectorAll('[data-outside-hours-band]').length).toBe(0);
  });

  it('draws the now line at 22:15 on today', async () => {
    setSystemTime(new Date('2026-12-15T22:15:00.000Z'));
    await mountView('day', '2026-12-15');
    await screen.findByText('Tue, Dec 15');
    const line = [...document.querySelectorAll<HTMLElement>('div')].find((el) => el.style.top === '1602px');
    expect(line).toBeTruthy();
  });
});

describe('opening scroll', () => {
  it('opens with 08:30 exactly at the first visible row', async () => {
    await mountView('day', '2026-12-15', {
      handlers: { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') },
    });
    await waitFor(() => expect(scroller('day').scrollTop).toBe(612));
  });

  it('scrolls again when late settings arrive before the user scrolls', async () => {
    const deferred = deferredSettings('08:30', '17:30');
    await mountView('day', '2026-12-15', { handlers: { 'GET /v1/calendar/settings': deferred.handler } });
    await waitFor(() => expect(scroller('day').scrollTop).toBe(648));
    deferred.open();
    await waitFor(() => expect(scroller('day').scrollTop).toBe(612));
  });

  it('keeps the user position when late settings arrive after the user scrolled', async () => {
    const deferred = deferredSettings('08:30', '17:30');
    await mountView('day', '2026-12-15', { handlers: { 'GET /v1/calendar/settings': deferred.handler } });
    await waitFor(() => expect(scroller('day').scrollTop).toBe(648));
    act(() => {
      const el = scroller('day');
      el.scrollTop = 900;
      fireEvent.scroll(el);
    });
    deferred.open();
    await waitFor(() => expect(document.querySelector('[data-outside-hours-band]')).toBeTruthy());
    await sleep(50);
    expect(scroller('day').scrollTop).toBe(900);
  });

  it('keeps the position on week and zone change, and resets on view change', async () => {
    await mountView('week', '2026-12-15', {
      handlers: { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') },
    });
    await waitFor(() => expect(scroller('week').scrollTop).toBe(612));
    act(() => {
      const el = scroller('week');
      el.scrollTop = 800;
      fireEvent.scroll(el);
    });
    act(() => useCalendarUiStore.setState({ selectedDate: '2026-12-22' }));
    await sleep(50);
    expect(scroller('week').scrollTop).toBe(800);
    act(() => useCalendarUiStore.setState({ primaryTimezone: 'PST (GMT-8)' }));
    await sleep(50);
    expect(scroller('week').scrollTop).toBe(800);
    act(() => useCalendarUiStore.setState({ viewMode: 'day' }));
    await waitFor(() => expect(scroller('day').scrollTop).toBe(612));
  });
});

describe('sticky header, all-day row and stacking', () => {
  it('keeps the all-day row inside the sticky header with its own capped scroll', async () => {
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
    await mountView('day', '2026-12-15', { events: [allDay] });
    const chip = await screen.findByText('Holiday prep');
    const sticky = chip.closest('[data-sticky-header]');
    expect(sticky).toBeTruthy();
    expect(sticky?.className).toContain('z-30');
    const row = chip.closest('[data-allday-row]');
    expect(row?.className).toContain('overflow-y-auto');
    expect(row?.className).toContain('max-h-');
    const slot = await screen.findByRole('button', { name: /Schedule on .* at 09:00$/ });
    expect(slot.parentElement?.className).toContain('isolate');
  });
});

describe('clicking an empty slot and form defaults', () => {
  it('opens the form at 20:00 with the outside-working-hours notice', async () => {
    await mountView('day', '2026-12-15');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 20:00' }));
    // A slot click drafts in place; More options opens the full form at that time.
    await user.click(await screen.findByRole('button', { name: 'More options' }));
    expect(await screen.findByText('This time is outside your working hours.')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Start time' }).textContent).toContain('20:00');
  });

  it('shows the hours notice next to the holiday line', async () => {
    const holiday = { id: 'h', name: 'Founders Day', occursOn: '2026-12-15', kind: 'public', createdAt: '', updatedAt: '' };
    await mountView('day', '2026-12-15', { handlers: { 'GET /v1/calendar/holidays': () => Response.json({ data: [holiday], nextCursor: null }) } });
    await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 07:00' });
    act(() => useCalendarUiStore.getState().openCreateEventModal({ date: '2026-12-15', startHour: 7 }));
    expect(await screen.findByText('Public holiday: Founders Day')).toBeTruthy();
    expect(screen.getByText('This time is outside your working hours.')).toBeTruthy();
  });

  it('does not clamp a prefilled slot start to working hours', () => {
    const { result } = renderHook(() =>
      useEventFormTimes({ open: true, editingEvent: null, prefill: { startHour: 20 }, workStartHour: 9, workEndHour: 18 })
    );
    expect(result.current.startHourValue).toBe(20);
    expect(result.current.durationHoursValue).toBe(1);
  });

  it('keeps a user-changed start and length when settings arrive late', () => {
    let workStartHour = 9;
    let workEndHour = 18;
    const { result, rerender } = renderHook(() =>
      useEventFormTimes({ open: true, editingEvent: null, prefill: null, workStartHour, workEndHour })
    );
    expect(result.current.startHourValue).toBe(10);
    act(() => {
      result.current.onStartHourChange('14');
      result.current.setDuration('2');
    });
    workStartHour = 8.5;
    workEndHour = 17.5;
    rerender();
    expect(result.current.startHourValue).toBe(14);
    expect(result.current.durationHoursValue).toBe(2);
  });

  it('updates untouched defaults when settings arrive late', () => {
    let workStartHour = 9;
    let workEndHour = 18;
    const { result, rerender } = renderHook(() =>
      useEventFormTimes({ open: true, editingEvent: null, prefill: null, workStartHour, workEndHour })
    );
    workStartHour = 11;
    workEndHour = 19;
    rerender();
    expect(result.current.startHourValue).toBe(11);
  });
});

describe('keyboard slots', () => {
  it('has one tab stop among day slots; arrows, Home and End move it; Enter opens the form', async () => {
    await mountView('day', '2026-12-15');
    const slots = await screen.findAllByRole('button', { name: /^Schedule on / });
    const tabStops = slots.filter((s) => s.tabIndex === 0);
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0].getAttribute('aria-label')).toContain('at 09:00');

    act(() => tabStops[0].focus());
    expect(document.activeElement).toBe(tabStops[0]);
    fireEvent.keyDown(tabStops[0], { key: 'ArrowDown' });
    const ten = screen.getByRole('button', { name: /at 10:00$/ });
    expect(document.activeElement).toBe(ten);
    expect(ten.tabIndex).toBe(0);

    fireEvent.keyDown(ten, { key: 'End' });
    expect(document.activeElement?.getAttribute('aria-label')).toContain('at 23:00');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement?.getAttribute('aria-label')).toContain('at 00:00');

    const user = userEvent.setup();
    await user.keyboard('{Enter}');
    // Enter drafts at the focused slot; its full form keeps the working-hours notice.
    const draft = await screen.findByRole('dialog', { name: 'New event' });
    expect(within(draft).getByRole('combobox', { name: 'Start time' }).textContent).toContain('00:00');
    await user.click(within(draft).getByRole('button', { name: 'More options' }));
    expect(await screen.findByText('This time is outside your working hours.')).toBeTruthy();
  });
});

describe('focus-opened popovers and scrolling', () => {
  it('does not move the grid when a partly visible card is clicked', async () => {
    const ev = timedEvent('ev-partly', 'Partly visible card', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z');
    await mountView('day', '2026-12-15', { events: [ev] });
    await screen.findByText('Partly visible card');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    // Bottom 66 px below the 600 px viewport: a focus would scroll it into view, a click must not.
    stubRect(cardByTitle('Partly visible card'), 598, 666);
    const user = userEvent.setup();
    await user.click(cardByTitle('Partly visible card'));
    await sleep(50);
    expect(container.scrollTop).toBe(648);
  });

  it('scrolls a focus-opened 20:00 card into view', async () => {
    const ev = timedEvent('ev-focus', 'Focus target', '2026-12-15T20:00:00.000Z', '2026-12-15T21:00:00.000Z');
    await mountView('day', '2026-12-15', { events: [ev], eventsById: { 'ev-focus': ev } });
    await screen.findByText('Focus target');
    const container = stubViewport();
    await waitFor(() => expect(container.scrollTop).toBe(648));
    stubRect(cardByTitle('Focus target'), 800, 868);
    act(() => useCalendarUiStore.getState().focusCalendarEvent('ev-focus', null));
    await waitFor(() => expect(container.scrollTop).toBe(916));
  });

  it('opens a week and then a day again at working hours, not at the focus from before the view change', async () => {
    // The focus is not stubbed per element: a view that mounts again creates new elements, and its
    // focus is handled while it mounts. These rects are in place before the first mount.
    const restore = stubRectsWhere((el) => {
      if (el.hasAttribute('data-calendar-scroll')) return { top: 0, bottom: 600 };
      if (el.hasAttribute('data-sticky-header')) return { top: 0, bottom: 50 };
      if (el.getAttribute('data-popover-key') === 'day-ev-focus') return { top: 800, bottom: 868 };
      return null;
    });
    try {
      const ev = timedEvent('ev-focus', 'Focus target', '2026-12-15T20:00:00.000Z', '2026-12-15T21:00:00.000Z');
      await mountView('day', '2026-12-15', {
        events: [ev],
        eventsById: { 'ev-focus': ev },
        handlers: { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') },
      });
      await screen.findByText('Focus target');
      await waitFor(() => expect(scroller('day').scrollTop).toBe(612));
      act(() => useCalendarUiStore.getState().focusCalendarEvent('ev-focus', null));
      await waitFor(() => expect(scroller('day').scrollTop).toBe(880));

      act(() => useCalendarUiStore.setState({ viewMode: 'week' }));
      await waitFor(() => expect(scroller('week').scrollTop).toBe(612));

      act(() => useCalendarUiStore.setState({ viewMode: 'day' }));
      await waitFor(() => expect(scroller('day').scrollTop).toBe(612));
      await sleep(50);
      expect(scroller('day').scrollTop).toBe(612);
    } finally {
      restore();
    }
  });
});

/** Stubs getBoundingClientRect for the elements `rectOf` names; the others keep the real method. */
function stubRectsWhere(rectOf: (el: HTMLElement) => { top: number; bottom: number } | null): () => void {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const rect = rectOf(this as HTMLElement);
    if (!rect) return original.call(this);
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: 0,
      right: 100,
      width: 100,
      height: rect.bottom - rect.top,
      x: 0,
      y: rect.top,
      toJSON: () => ({}),
    } as DOMRect;
  };
  return () => {
    Element.prototype.getBoundingClientRect = original;
  };
}

describe('rooms full-day grid', () => {
  it('opens scrolled to working hours when rooms load late, and restores position after Show all rooms', async () => {
    let openRooms!: () => void;
    const gate = new Promise<void>((resolve) => {
      openRooms = resolve;
    });
    const handlers = {
      'GET /v1/calendar/rooms': async () => {
        await gate;
        return Response.json({ data: [roomRow()], nextCursor: null });
      },
      'GET /v1/calendar/rooms/timeline': () => Response.json({ data: [], nextCursor: null }),
    };
    await mountView('rooms', '2026-12-15', { handlers });
    expect(await screen.findByRole('button', { name: 'Show all rooms' })).toBeTruthy();
    openRooms();
    await screen.findByText('Boardroom');
    await waitFor(() => expect(scroller('rooms').scrollLeft).toBe(828));

    act(() => {
      const el = scroller('rooms');
      el.scrollLeft = 500;
      fireEvent.scroll(el);
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Room size: Any size' }));
    await user.click(await screen.findByRole('menuitemradio', { name: '10+ people' }));
    await user.click(await screen.findByRole('button', { name: 'Show all rooms' }));
    await screen.findByText('Boardroom');
    await waitFor(() => expect(scroller('rooms').scrollLeft).toBe(500));
  });

  it('draws a 10-minute booking at least half an hour wide at its own time', async () => {
    await mountView('rooms', '2026-12-15', {
      handlers: roomsHandlers([
        bookingEntry({
          title: 'Short booking',
          startAt: '2026-12-15T10:00:00.000Z',
          endAt: '2026-12-15T10:10:00.000Z',
        }),
      ]),
    });
    const card = cardByTitle(await screen.findByText('Short booking').then(() => 'Short booking'));
    expect(card.style.left).toContain('41.666');
    const widthPct = Number(/([\d.]+)%/.exec(card.style.width)?.[1] ?? 0);
    expect(widthPct).toBeGreaterThanOrEqual(0.5 / 24 * 100 - 1e-9);
    expect(card.textContent).toContain('10:00–10:10');
  });

  it('shows a booking that began yesterday in today segment, In use at 01:00, with the real range', async () => {
    setSystemTime(new Date('2026-12-15T01:00:00.000Z'));
    await mountView('rooms', '2026-12-15', {
      handlers: roomsHandlers([
        bookingEntry({
          title: 'Late booking',
          startAt: '2026-12-14T23:00:00.000Z',
          endAt: '2026-12-15T02:00:00.000Z',
        }),
      ]),
    });
    expect(await screen.findByText('In use')).toBeTruthy();
    const card = cardByTitle('Late booking');
    expect(card.style.left).toContain('0%');
    expect(card.textContent).toContain('23:00–02:00');
  });
});
