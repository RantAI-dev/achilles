import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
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

    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    expectAbsent(screen.queryByRole('heading', { name: 'Old Sync' }));
    expect(screen.getByText('Old Sync').className).toContain('line-through');
    expect(screen.getByText('Cancelled').className).not.toContain('sr-only');
  });
});

describe('HomeSchedule with multiple live meetings', () => {
  it('offers Join for every live meeting, each reaching its own meeting', () => {
    const joined: string[] = [];
    render(
      <HomeSchedule
        today={[]}
        upcoming={[]}
        liveMeetings={[
          { id: 'mtg-alpha', title: 'Alpha sync' },
          { id: 'mtg-beta', title: 'Beta sync' },
        ]}
        onOpen={() => {}}
        onJoin={(id) => joined.push(id)}
        onAll={() => {}}
      />
    );

    // The first live meeting keeps the focus card; the second gets its own Join row.
    expect(screen.getByRole('heading', { name: 'Alpha sync' })).toBeTruthy();
    expect(screen.getByText('Beta sync')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join meeting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Join Beta sync meeting' }));
    expect(joined).toEqual(['mtg-alpha', 'mtg-beta']);
  });

  it('keeps the single-live look unchanged with one live meeting', () => {
    render(
      <HomeSchedule
        today={[]}
        upcoming={[]}
        liveMeetings={[{ id: 'mtg-alpha', title: 'Alpha sync' }]}
        onOpen={() => {}}
        onJoin={() => {}}
        onAll={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'Alpha sync' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Join meeting' })).toHaveLength(1);
    expectAbsent(screen.queryByRole('button', { name: 'Join Alpha sync meeting' }));
    expectAbsent(screen.queryByText('Live now'));
  });

  it('focuses a live calendar event and still offers the other live meeting', () => {
    const joined: string[] = [];
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    render(
      <HomeSchedule
        today={[scheduleEvent({ id: 'Live Sync', meetingId: 'mtg-live', startAt: at(-1), endAt: at(1) })]}
        upcoming={[]}
        liveMeetings={[
          { id: 'mtg-live', title: 'Live Sync' },
          { id: 'mtg-beta', title: 'Beta sync' },
        ]}
        onOpen={() => {}}
        onJoin={(id) => joined.push(id)}
        onAll={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'Live Sync' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join Beta sync meeting' }));
    expect(joined).toEqual(['mtg-beta']);
    // The focused event is not repeated as a plain calendar row.
    expect(screen.getAllByText('Live Sync')).toHaveLength(1);
  });

  it('does not repeat a second live calendar event as a plain row', () => {
    const joined: string[] = [];
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    render(
      <HomeSchedule
        today={[
          scheduleEvent({ id: 'First Sync', meetingId: 'mtg-a', startAt: at(-1), endAt: at(1) }),
          scheduleEvent({ id: 'Second Sync', meetingId: 'mtg-b', startAt: at(-1), endAt: at(1) }),
        ]}
        upcoming={[]}
        liveMeetings={[
          { id: 'mtg-a', title: 'First Sync' },
          { id: 'mtg-b', title: 'Second Sync' },
        ]}
        onOpen={() => {}}
        onJoin={(id) => joined.push(id)}
        onAll={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'First Sync' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join Second Sync meeting' }));
    expect(joined).toEqual(['mtg-b']);
    expect(screen.getAllByText('Second Sync')).toHaveLength(1);
  });

  it('never joins an unrelated live meeting from the card of an event that has none', () => {
    const joined: string[] = [];
    const now = Date.now();
    const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
    render(
      <HomeSchedule
        today={[scheduleEvent({ id: 'Design review', meetingId: null, startAt: at(-1), endAt: at(1) })]}
        upcoming={[]}
        liveMeetings={[{ id: 'mtg-sprint', title: 'Sprint sync' }]}
        onOpen={() => {}}
        onJoin={(id) => joined.push(id)}
        onAll={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'Design review' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Join Sprint sync meeting' }));
    expect(joined).toEqual(['mtg-sprint']);
  });
});
