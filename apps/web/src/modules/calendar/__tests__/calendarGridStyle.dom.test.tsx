// The look of the day and week grids: the event that is going on now.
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

describe('the day and week grid', () => {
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
