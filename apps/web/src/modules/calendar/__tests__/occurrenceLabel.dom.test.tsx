// The popover line under the title says what kind of occurrence it is: one that only got its own
// row — renamed or cancelled, still starting when its instance starts — is an occurrence of the
// repeating event; one that starts somewhere else is a moved occurrence. The label must not say
// "Moved" for every exception row.
import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { useCalendarUiStore } from '../../../store/calendarUiStore';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow, mountCalendar, resetCalendarStore } from './calendarFocus.harness';

const MASTER = '0193b2c4-0000-7000-8000-0000000000a0';
const INSTANCE_START = '2026-12-15T10:00:00.000Z';

function exceptionRow(over: Record<string, unknown>): Record<string, unknown> {
  return eventRow({
    id: '0193b2c4-0000-7000-8000-0000000000e9',
    rrule: null,
    seriesId: MASTER,
    recurrenceInstanceStart: INSTANCE_START,
    ...over,
  });
}

// The provider pins its persisted zone while mounting, so the zone is set after it settles; the
// picked day is set before it, since nothing in the harness overwrites it.
async function mountWith(row: Record<string, unknown>, title: string) {
  resetCalendarStore('2026-12-15');
  mountCalendar({ events: [row] });
  await screen.findByRole('button', { name: /New Event/i });
  act(() => useCalendarUiStore.setState({ primaryTimezone: 'UTC (GMT+0)' }));
  const user = userEvent.setup();
  await user.click(await screen.findByText(title));
  return user;
}

afterEach(() => {
  cleanup();
});

describe('the popover line for an occurrence with its own row', () => {
  it('a renamed occurrence, still starting when its instance starts, is not moved', async () => {
    await mountWith(exceptionRow({ title: 'Renamed sync' }), 'Renamed sync');
    expect(await screen.findByText('Occurrence of a repeating event')).toBeTruthy();
    expectAbsent(screen.queryByText('Moved occurrence of a repeating event'));
  });

  it('a moved occurrence starts somewhere else and says so', async () => {
    await mountWith(
      exceptionRow({
        title: 'Moved sync',
        startAt: '2026-12-15T14:00:00.000Z',
        endAt: '2026-12-15T15:00:00.000Z',
        startLocal: '2026-12-15T14:00:00',
      }),
      'Moved sync'
    );
    expect(await screen.findByText('Moved occurrence of a repeating event')).toBeTruthy();
    expectAbsent(screen.queryByText('Occurrence of a repeating event'));
  });
});
