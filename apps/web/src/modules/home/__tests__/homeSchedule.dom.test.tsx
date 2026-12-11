import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { HomeSchedule } from '../HomeSide';
import type { ScheduleEvent } from '../useHomeSchedule';

afterEach(() => cleanup());

function scheduleEvent(over: Partial<ScheduleEvent> & { id: string }): ScheduleEvent {
  const now = Date.now();
  const start = new Date(now + 2 * 3_600_000);
  const end = new Date(now + 3 * 3_600_000);
  return {
    title: over.id,
    range: '10:00–11:00',
    dateLabel: 'Mon 7 Dec',
    date: start.toISOString().slice(0, 10),
    detail: 'Ada',
    color: 'blue',
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    isAllDay: false,
    startTime: '10:00',
    meetingId: null,
    cancelledAt: null,
    cancelledById: null,
    cancelledByDisplayName: null,
    ...over,
  };
}

describe('HomeSchedule with a cancelled event', () => {
  it('focuses the live event with Join, and shows the cancelled one struck through in the rows', () => {
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    render(
      <HomeSchedule
        today={[
          scheduleEvent({ id: 'Old Sync', cancelledAt: '2026-12-06T12:00:00.000Z', meetingId: 'mtg-old', startAt: at(2), endAt: at(3) }),
          scheduleEvent({ id: 'Live Sync', meetingId: 'mtg-live', startAt: at(4), endAt: at(5) }),
        ]}
        upcoming={[]}
        onOpen={() => {}}
        onJoin={() => {}}
        onAll={() => {}}
      />
    );

    // The focus card is the live event, the only one offering Join.
    expect(screen.getByRole('heading', { name: 'Live Sync' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Join meeting' })).toHaveLength(1);

    const rowTitle = screen.getByText('Old Sync');
    expect(rowTitle.className).toContain('line-through');
    // The word itself is visible on the row, not only screen-reader text.
    expect(screen.getByText('Cancelled').className).not.toContain('sr-only');
  });

  it('never focuses a cancelled event when it is the only one today', () => {
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    render(
      <HomeSchedule
        today={[scheduleEvent({ id: 'Old Sync', cancelledAt: '2026-12-06T12:00:00.000Z', meetingId: 'mtg-old', startAt: at(2), endAt: at(3) })]}
        upcoming={[]}
        onOpen={() => {}}
        onJoin={() => {}}
        onAll={() => {}}
      />
    );

    expect(screen.queryByRole('button', { name: 'Join meeting' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Old Sync' })).toBeNull();
    expect(screen.getByText('Old Sync').className).toContain('line-through');
    expect(screen.getByText('Cancelled').className).not.toContain('sr-only');
  });
});
