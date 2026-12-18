// Off-hours fold away in the Day and Week grids, and each person can set their own working hours.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  installLayoutStubs,
  mountView,
  restoreLayoutStubs,
  settingsHandler,
  timedEvent,
} from './calendarFullDay.harness';

beforeEach(() => {
  installLayoutStubs();
});

afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const early = timedEvent('ev-gym', 'Early gym', '2026-12-15T06:00:00.000Z', '2026-12-15T07:00:00.000Z');
const standup = timedEvent('ev-standup', 'Standup', '2026-12-15T10:00:00.000Z', '2026-12-15T10:30:00.000Z');

describe('folded off-hours', () => {
  it('folds the hours outside work into rows that count their events and open on a click', async () => {
    const user = userEvent.setup();
    await mountView('day', '2026-12-15', {
      events: [early, standup],
      handlers: { 'GET /v1/calendar/settings': settingsHandler('09:00', '18:00') },
    });
    await screen.findByText('Standup');
    expect(screen.queryByText('Early gym')).toBeNull();
    // The hour column and every day column offer the same way in.
    expect(screen.getAllByRole('button', { name: 'Show 18:00–24:00' }).length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: '1 event at 00:00–09:00. Show' }));
    await screen.findByText('Early gym');
    expect(screen.queryAllByRole('button', { name: 'Show 00:00–09:00' })).toHaveLength(0);
  });

});
