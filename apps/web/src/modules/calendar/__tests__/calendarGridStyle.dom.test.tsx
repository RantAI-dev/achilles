// The look of the day and week grids: one-line day heads, holidays with the all-day events, the
// current time in the hour column, and the event that is going on now.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import {
  busyRow,
  cardByTitle,
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  teamBusyHandlers,
  timedEvent,
} from './calendarFullDay.harness';
import { useWorkHoursStore } from '../workHoursPrefs';
import { openAllHours } from './openAllHours';

beforeEach(() => {
  openAllHours();
  installLayoutStubs();
});

afterEach(() => {
  cleanup();
  restoreLayoutStubs();
  setSystemTime();
});

const holiday = {
  id: 'hol-1',
  occursOn: '2026-12-16',
  name: 'Founders Day',
  kind: 'company',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const holidays = { 'GET /v1/calendar/holidays': () => Response.json({ data: [holiday], nextCursor: null }) };

describe('the day and week grid', () => {
  it('shows a holiday in the all-day row, and no row on a day without one', async () => {
    await mountView('week', '2026-12-15', { handlers: holidays });
    const chip = await screen.findByTitle('Company day off: Founders Day');
    expect(chip.closest('[data-allday-row]') === null).toBe(false);

    cleanup();
    await mountView('day', '2026-12-15', { handlers: holidays });
    await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
    expect(document.querySelector('[data-allday-row]') === null).toBe(true);

    cleanup();
    await mountView('day', '2026-12-16', { handlers: holidays });
    expect((await screen.findByTitle('Company day off: Founders Day')).closest('[data-allday-row]') === null).toBe(false);
  });

  it('puts the time in the hour column, and hides the hour label it would cover', async () => {
    setSystemTime(new Date('2026-12-15T10:05:00.000Z'));
    await mountView('week', '2026-12-15');
    await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
    const pill = document.querySelector('[data-now-pill]');
    expect(pill?.textContent).toBe('10:05');
    const labels = pill?.parentElement?.textContent ?? '';
    expect(labels).toContain('09:00');
    expect(labels).not.toContain('10:00');
    expect(labels).toContain('11:00');
    expect(document.querySelectorAll('[data-now-line]')).toHaveLength(1);
    // Every other day of the week gets the faint line.
    const days = screen.getAllByRole('button', { name: /^Schedule on .* at 09:00$/ }).length;
    expect(document.querySelectorAll('[data-now-faint]')).toHaveLength(days - 1);
  });

  it('keeps the time pill inside the grid at midnight', async () => {
    setSystemTime(new Date('2026-12-15T00:00:00.000Z'));
    await mountView('day', '2026-12-15');
    await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
    expect(document.querySelector<HTMLElement>('[data-now-pill]')?.style.top).toBe('9px');
  });

  it('shows no current time while it is inside a folded run', async () => {
    useWorkHoursStore.setState({ fallback: { hours: null, folded: { early: true, late: true } } });
    setSystemTime(new Date('2026-12-15T22:28:00.000Z'));
    for (const view of ['day', 'week'] as const) {
      cleanup();
      await mountView(view, '2026-12-15');
      await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
      expect(document.querySelectorAll('[data-now-pill], [data-now-line], [data-now-faint]')).toHaveLength(0);
    }
  });

  it('shows no current time in a week without today', async () => {
    setSystemTime(new Date('2026-12-28T10:05:00.000Z'));
    await mountView('week', '2026-12-15');
    await screen.findByRole('button', { name: 'Schedule on Tue, Dec 15 at 09:00' });
    expect(document.querySelectorAll('[data-now-pill], [data-now-line], [data-now-faint]')).toHaveLength(0);
  });

  it('fills only the event that is going on now', async () => {
    setSystemTime(new Date('2026-12-15T10:05:00.000Z'));
    await mountView('day', '2026-12-15', {
      events: [
        timedEvent('ev-now', 'Going on', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z'),
        timedEvent('ev-next', 'Coming up', '2026-12-15T11:00:00.000Z', '2026-12-15T12:00:00.000Z'),
      ],
    });
    await screen.findByText('Going on');
    expect(cardByTitle('Going on').className).toContain('--ce-now');
    expect(cardByTitle('Coming up').className).not.toContain('--ce-now');
    // The small line stays opaque on the filled card, so it keeps its contrast.
    expect(cardByTitle('Going on').querySelector('.opacity-85') === null).toBe(true);
    expect(cardByTitle('Coming up').querySelector('.opacity-85') === null).toBe(false);
  });

  it('moves a busy block under a short event that ended before it, both full width', async () => {
    await mountView('day', '2026-12-15', {
      events: [timedEvent('ev-short', 'Quick check', '2026-12-15T09:00:00.000Z', '2026-12-15T09:10:00.000Z')],
      handlers: teamBusyHandlers([busyRow('2026-12-15T09:10:00.000Z', '2026-12-15T10:00:00.000Z')]),
    });
    const short = cardByTitle(await screen.findByText('Quick check').then(() => 'Quick check'));
    const busy = cardByTitle(await screen.findByText('Busy · Grace Hopper').then(() => 'Busy · Grace Hopper'));
    expect(parseFloat(busy.style.top)).toBe(parseFloat(short.style.top) + parseFloat(short.style.height) + 1);
    expect(busy.style.width).toBe(short.style.width);
    expect(short.style.width).toBe('calc(100% - 7px)');
  });
});
