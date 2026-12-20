// The look of the day and week grids: the event that is going on now.
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { cardByTitle, installLayoutStubs, mountView, restoreLayoutStubs, timedEvent } from './calendarFullDay.harness';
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
  });
});
