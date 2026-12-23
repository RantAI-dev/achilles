// Review fixes for the full-day grids: stacking, labels, keys, the now line, keyboard moves,
// the working-hours bands and the non-working tint, and the event form's late settings.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow } from './calendarFocus.harness';
import { useEventFormTimes } from '../useEventFormTimes';
import {
  ROOM_TWO_ID,
  bookingEntry,
  busyRow,
  cardByTitle,
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  roomRow,
  roomsHandlers,
  settingsHandler,
  teamBusyHandlers,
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

const tokens = (el: Element | null | undefined) => (el?.className ?? '').split(/\s+/);

const holidayPrep = eventRow({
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

describe('the event form keeps what the user changed', () => {
  it('leaves the length alone when late settings would clamp it against a start the user chose', () => {
    let workStartHour = 9;
    let workEndHour = 18;
    const { result, rerender } = renderHook(() =>
      useEventFormTimes({ open: true, editingEvent: null, prefill: null, workStartHour, workEndHour })
    );
    act(() => result.current.onStartHourChange('17'));
    workStartHour = 8.5;
    workEndHour = 17.5;
    rerender();
    expect(result.current.startHourValue).toBe(17);
    expect(result.current.durationHoursValue).toBe(1);
  });

  it('leaves the start alone when late settings would clamp it against a length the user chose', () => {
    let workStartHour = 9;
    let workEndHour = 18;
    const { result, rerender } = renderHook(() =>
      useEventFormTimes({ open: true, editingEvent: null, prefill: null, workStartHour, workEndHour })
    );
    act(() => result.current.setDuration('2'));
    workStartHour = 8.5;
    workEndHour = 10;
    rerender();
    expect(result.current.startHourValue).toBe(10);
    expect(result.current.durationHoursValue).toBe(2);
  });
});

describe('the rooms grid stacks and labels bookings', () => {
  it('keeps the sticky room column above the now line', async () => {
    setSystemTime(new Date('2026-12-15T10:00:00.000Z'));
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([]) });
    await screen.findByText('Boardroom');
    // The header corner and every row's room name must sit above the now line (z-20).
    const columns = [...document.querySelectorAll('[data-sticky-room-col]')];
    expect(columns.length).toBeGreaterThan(1);
    for (const column of columns) expect(tokens(column)).toContain('z-30');
    expect(tokens(document.querySelector('[data-now-line]'))).toContain('z-20');
  });

  it('says in visually hidden text that an unnamed booking started earlier', async () => {
    await mountView('rooms', '2026-12-15', {
      handlers: roomsHandlers([
        bookingEntry({
          title: null,
          eventId: null,
          startAt: '2026-12-14T23:00:00.000Z',
          endAt: '2026-12-15T02:00:00.000Z',
        }),
      ]),
    });
    const note = await screen.findByText(/started earlier on/);
    expect(tokens(note)).toContain('sr-only');
    expectAbsent(document.querySelector('[aria-label*="started earlier"]'));
  });

  it('draws the now line at 22:15 on today in the rooms grid', async () => {
    setSystemTime(new Date('2026-12-15T22:15:00.000Z'));
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([]) });
    await screen.findByText('Boardroom');
    expect(document.querySelector<HTMLElement>('[data-now-line]')?.style.left).toContain('92.70');
  });

  it('gives the rooms grid one tab stop', async () => {
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([]) });
    const slots = await screen.findAllByRole('button', { name: /^Book / });
    expect(slots.filter((s) => s.tabIndex === 0)).toHaveLength(1);
  });

  it('moves the rooms grid focus with arrows, Home and End', async () => {
    await mountView('rooms', '2026-12-15', {
      handlers: roomsHandlers([], [roomRow(), roomRow({ id: ROOM_TWO_ID, name: 'Studio' })]),
    });
    const start = await screen.findByRole('button', { name: 'Book Boardroom at 09:00' });
    act(() => start.focus());
    expect(pressFromActive('ArrowDown').getAttribute('aria-label')).toBe('Book Studio at 09:00');
    expect(pressFromActive('ArrowRight').getAttribute('aria-label')).toBe('Book Studio at 10:00');
    expect(pressFromActive('End').getAttribute('aria-label')).toBe('Book Studio at 23:00');
    expect(pressFromActive('Home').getAttribute('aria-label')).toBe('Book Studio at 00:00');
  });

  it('draws a booking that began yesterday from the left edge of today', async () => {
    await mountView('rooms', '2026-12-15', {
      handlers: roomsHandlers([
        bookingEntry({
          title: 'Late booking',
          startAt: '2026-12-14T23:00:00.000Z',
          endAt: '2026-12-15T02:00:00.000Z',
        }),
      ]),
    });
    expect(await screen.findByText('Late booking')).toBeTruthy();
    expect(cardByTitle('Late booking').style.left).toContain('0%');
  });

  it('gives two bookings with one id and start two popover keys', async () => {
    const booking = bookingEntry({
      title: 'Doubled booking',
      startAt: '2026-12-15T10:00:00.000Z',
      endAt: '2026-12-15T11:00:00.000Z',
    });
    await mountView('rooms', '2026-12-15', { handlers: roomsHandlers([booking, booking]) });
    await waitFor(() => expect(screen.getAllByText('Doubled booking')).toHaveLength(2));
    const keys = screen
      .getAllByText('Doubled booking')
      .map((node) => node.closest('[data-popover-key]')?.getAttribute('data-popover-key'));
    expect(keys.every((key) => typeof key === 'string')).toBe(true);
    expect(new Set(keys).size).toBe(2);
  });
});

describe('the week grid labels, stacks and reads its keys', () => {
  it('labels a continuation "until 02:00", and a middle day "all day"', async () => {
    const trip = timedEvent('ev-trip', 'Night train', '2026-12-15T22:00:00.000Z', '2026-12-18T02:00:00.000Z');
    await mountView('week', '2026-12-15', { events: [trip] });
    expect(await screen.findByText('until 02:00')).toBeTruthy();
    expect(screen.getAllByText('all day')).toHaveLength(2);
    expectAbsent(screen.queryByText(/26:00/));
  });

  it('draws the now line at 22:15 on today in the week grid', async () => {
    setSystemTime(new Date('2026-12-15T22:15:00.000Z'));
    await mountView('week', '2026-12-15');
    await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
    expect(document.querySelector<HTMLElement>('[data-now-line]')?.style.top).toBe('1602px');
  });

  it('gives the week grid one tab stop', async () => {
    await mountView('week', '2026-12-15');
    const slots = await screen.findAllByRole('button', { name: /^Schedule on / });
    expect(slots.filter((s) => s.tabIndex === 0)).toHaveLength(1);
  });

  it('moves the week grid focus with arrows, Home and End', async () => {
    await mountView('week', '2026-12-15');
    const start = await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
    act(() => start.focus());
    expect(pressFromActive('ArrowDown').getAttribute('aria-label')).toBe('Schedule on Tue, Dec 15 at 10:00');
    expect(pressFromActive('ArrowRight').getAttribute('aria-label')).toBe('Schedule on Wed, Dec 16 at 10:00');
    expect(pressFromActive('End').getAttribute('aria-label')).toBe('Schedule on Wed, Dec 16 at 23:00');
    expect(pressFromActive('Home').getAttribute('aria-label')).toBe('Schedule on Wed, Dec 16 at 00:00');
    expect(pressFromActive('ArrowLeft').getAttribute('aria-label')).toBe('Schedule on Tue, Dec 15 at 00:00');
  });

  it('gives the all-day chip a popover key, so a focus can open it', async () => {
    await mountView('week', '2026-12-15', { events: [holidayPrep] });
    const chip = (await screen.findByText('Holiday prep')).closest('[data-popover-key]');
    expect(chip?.getAttribute('data-popover-key')).toBe('week-allday-2026-12-15-ev-allday');
  });

  it('gives two busy blocks of one person at one time their own columns and keys', async () => {
    const row = busyRow('2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z');
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([row, row]) });
    await waitFor(() => expect(screen.getAllByText('Busy · Grace Hopper')).toHaveLength(2));
    const buttons = screen.getAllByText('Busy · Grace Hopper').map((n) => n.closest('button') as HTMLElement);
    expect(new Set(buttons.map((b) => b.getAttribute('data-popover-key'))).size).toBe(2);
    expect(buttons[0].style.left).not.toBe(buttons[1].style.left);
  });

  it('draws a busy block that began the day before on the next day', async () => {
    const night = busyRow('2026-12-15T22:00:00.000Z', '2026-12-16T02:00:00.000Z');
    await mountView('day', '2026-12-16', { handlers: teamBusyHandlers([night]) });
    await screen.findByText('Busy · Grace Hopper');
    expect(cardByTitle('Busy · Grace Hopper').style.top).toBe('2px');
  });

  it('shows the end date of an overnight busy block in its popover', async () => {
    const night = busyRow('2026-12-15T22:00:00.000Z', '2026-12-16T02:00:00.000Z');
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([night]) });
    await screen.findByText('Busy · Grace Hopper');
    const card = cardByTitle('Busy · Grace Hopper');
    const user = userEvent.setup();
    await user.click(card);
    expect(await screen.findByText('Tue, Dec 15 · 22:00 – Wed 02:00')).toBeTruthy();
  });
});

describe('the working-hours bands', () => {
  const settings = { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') };

  function expectFullMutedBands() {
    const bands = [...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')];
    expect(bands.length).toBeGreaterThan(0);
    for (const band of bands) expect(tokens(band)).toContain('bg-muted');
  }

  it('shades the outside hours with full bg-muted in the day grid', async () => {
    await mountView('day', '2026-12-15', { handlers: settings });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBe(2));
    expectFullMutedBands();
  });

  it('shades the outside hours with full bg-muted in the week grid', async () => {
    await mountView('week', '2026-12-15', { handlers: settings });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBeGreaterThan(2));
    expectFullMutedBands();
  });

  it('shades the outside hours with full bg-muted in the rooms grid', async () => {
    await mountView('rooms', '2026-12-15', { handlers: { ...settings, ...roomsHandlers([]) } });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBeGreaterThan(0));
    expectFullMutedBands();
  });

  it('places the rooms bands at 08:30 and 17:30 across the 24 hours', async () => {
    await mountView('rooms', '2026-12-15', { handlers: { ...settings, ...roomsHandlers([]) } });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]')).toHaveLength(2));
    const [early, late] = [...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')];
    expect(Number.parseFloat(early.style.width)).toBeCloseTo((8.5 / 24) * 100, 3);
    expect(Number.parseFloat(late.style.left)).toBeCloseTo((17.5 / 24) * 100, 3);
    expect(Number.parseFloat(late.style.width)).toBeCloseTo((6.5 / 24) * 100, 3);
  });

  it('keeps the working-hours tint of a non-working day between the bands, never over them', async () => {
    await mountView('week', '2026-12-19', {
      handlers: { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') },
    });
    act(() => useCalendarUiStore.setState({ showNonWorkingDays: true }));
    const tint = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-working-tint]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    const bands = [...(tint.parentElement?.querySelectorAll<HTMLElement>('[data-outside-hours-band]') ?? [])];
    expect(bands).toHaveLength(2);
    expect(tint.style.top).toBe('612px');
    expect(tint.style.height).toBe('648px');
    expect(bands[0].style.height).toBe('612px');
    expect(bands[1].style.top).toBe('1260px');
    expect(tokens(tint)).toContain('bg-muted');
  });
});

describe('the bands and the tint sit behind the slots', () => {
  const settings = { 'GET /v1/calendar/settings': settingsHandler('08:30', '17:30') };

  // A band or tint is the lowest layer of its isolated body. The slots above it are not positioned
  // and stay transparent when idle, so the hour lines, the slot hover and the "+ hour" hint show.
  function expectBehindSlots(layers: HTMLElement[]) {
    expect(layers.length).toBeGreaterThan(0);
    for (const layer of layers) {
      expect(tokens(layer)).toContain('-z-10');
      const body = layer.closest<HTMLElement>('.isolate');
      expect(body).toBeTruthy();
      const slots = [...(body?.querySelectorAll<HTMLElement>('[data-slot-key]') ?? [])];
      expect(slots.length).toBeGreaterThan(0);
      for (const slot of slots) {
        expect(tokens(slot).filter((t) => /^(bg-|z-|relative$|absolute$)/.test(t))).toEqual([]);
      }
    }
  }

  it('puts the day grid bands behind its slots', async () => {
    await mountView('day', '2026-12-15', { handlers: settings });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBe(2));
    expectBehindSlots([...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')]);
  });

  it('puts the day grid non-working tint behind its slots', async () => {
    // Today's column takes the today tint instead, so the viewed Saturday must not be today.
    setSystemTime(new Date('2026-12-16T09:00:00.000Z'));
    await mountView('day', '2026-12-19', { handlers: settings });
    const tint = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-working-tint]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expectBehindSlots([tint, ...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')]);
  });

  it('puts the week grid bands and the non-working tint behind the slots of each day', async () => {
    await mountView('week', '2026-12-19', { handlers: settings });
    act(() => useCalendarUiStore.setState({ showNonWorkingDays: true }));
    const tint = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-working-tint]');
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBeGreaterThan(2));
    expectBehindSlots([tint, ...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')]);
  });

  it('puts the rooms grid bands behind its slots', async () => {
    await mountView('rooms', '2026-12-15', { handlers: { ...settings, ...roomsHandlers([]) } });
    await waitFor(() => expect(document.querySelectorAll('[data-outside-hours-band]').length).toBeGreaterThan(0));
    expectBehindSlots([...document.querySelectorAll<HTMLElement>('[data-outside-hours-band]')]);
  });
});

function pressFromActive(key: string): HTMLElement {
  const el = document.activeElement as HTMLElement;
  fireEvent.keyDown(el, { key });
  return document.activeElement as HTMLElement;
}
