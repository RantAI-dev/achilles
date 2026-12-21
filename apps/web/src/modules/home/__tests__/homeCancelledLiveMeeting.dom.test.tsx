// A meeting that is still running behind a cancelled event stays in Home's live widget with its
// Join action and in the header count until the meeting ends. The schedule rows come from
// `buildHomeSchedule`, so the meeting link surviving a cancel is part of what is pinned here.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { EventResponse } from '../../../api/clients/calendar';
import { expectAbsent } from '../../../test/expectAbsent';
import { homeMeetingsTodayCount } from '../homeMeetingCount';
import { HomeSchedule } from '../HomeSide';
import { buildHomeSchedule } from '../useHomeSchedule';

afterEach(() => cleanup());

const MEETING_ID = 'mtg-cancelled-live';

function wireEvent(over: { id: string; title: string; startAt: string; endAt: string; cancelledAt: string | null }): EventResponse {
  return {
    id: over.id,
    title: over.title,
    description: '',
    location: '',
    layer: 'personal',
    color: 'blue',
    isAllDay: false,
    startAt: over.startAt,
    endAt: over.endAt,
    startLocal: over.startAt.slice(0, 19),
    timeZone: 'UTC',
    durationMinutes: 60,
    startOn: null,
    endOn: null,
    organizerId: 'me',
    organizerDisplayName: 'Ada',
    roomId: null,
    teamId: null,
    attendees: [{ userId: 'me', displayName: 'Ada', rsvp: 'accepted' }],
    kind: 'event',
    showAs: 'busy',
    visibility: 'default',
    conference: { provider: 'achilles', meetingId: MEETING_ID, joinUrl: `https://meet.test/${MEETING_ID}` },
    agendaDocId: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: null,
    cancelledAt: over.cancelledAt,
    cancelledById: over.cancelledAt === null ? null : 'me',
    cancelledByDisplayName: over.cancelledAt === null ? null : 'Ada',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

describe('Home live widget with a cancelled event whose meeting is running', () => {
  it('offers Join for the live meeting and counts it, then drops both when the meeting ends', () => {
    const now = Date.now();
    const startAt = new Date(now - 30 * 60_000).toISOString();
    const endAt = new Date(now + 30 * 60_000).toISOString();
    const todayIso = startAt.slice(0, 10);
    const schedule = buildHomeSchedule(
      [wireEvent({ id: 'ev-cancelled', title: 'Cancelled sync', startAt, endAt, cancelledAt: '2026-12-06T12:00:00.000Z' })],
      [],
      'me',
      'UTC',
      todayIso
    );
    expect(schedule.today).toHaveLength(1);
    expect(schedule.today[0].meetingId).toBe(MEETING_ID);

    const joined: string[] = [];
    const props = (liveMeetings: readonly { id: string; title: string }[]) => ({
      today: schedule.today,
      upcoming: schedule.upcoming,
      liveMeetings,
      onOpen: () => {},
      onJoin: (id: string) => joined.push(id),
      onAll: () => {},
    });

    // No live meeting yet: the cancelled event does not pose as live and offers no Join.
    const view = render(<HomeSchedule {...props([])} />);
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    expectAbsent(screen.queryByRole('heading', { name: 'Cancelled sync' }));
    expect(homeMeetingsTodayCount(schedule.today, [], todayIso, 'UTC')).toBe(0);

    // The meeting is running behind the cancelled event: the focus card carries it, once.
    view.rerender(<HomeSchedule {...props([{ id: MEETING_ID, title: 'Cancelled sync' }])} />);
    expect(screen.getByRole('heading', { name: 'Cancelled sync' })).toBeTruthy();
    expect(screen.getAllByText('Cancelled sync')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(joined).toEqual([MEETING_ID]);
    expect(
      homeMeetingsTodayCount(
        schedule.today,
        [
          {
            id: MEETING_ID,
            kind: 'scheduled',
            status: 'live',
            startedAt: startAt,
            endedAt: null,
            calendarEventId: 'ev-cancelled',
          },
        ],
        todayIso,
        'UTC'
      )
    ).toBe(1);

    // The meeting has ended: no Join, no focus, no count; the cancelled row remains.
    view.rerender(<HomeSchedule {...props([])} />);
    expectAbsent(screen.queryByRole('button', { name: 'Join meeting' }));
    expectAbsent(screen.queryByRole('heading', { name: 'Cancelled sync' }));
    expect(screen.getByText('Cancelled sync').className).toContain('line-through');
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(
      homeMeetingsTodayCount(
        schedule.today,
        [
          {
            id: MEETING_ID,
            kind: 'scheduled',
            status: 'ended',
            startedAt: startAt,
            endedAt: endAt,
            calendarEventId: 'ev-cancelled',
          },
        ],
        todayIso,
        'UTC'
      )
    ).toBe(0);
  });
});

describe('one live meeting shared by two of today occurrences', () => {
  const now = Date.now();
  const at = (mins: number) => new Date(now + mins * 60_000).toISOString();

  it('focuses the occurrence that stands, not the cancelled earlier one', () => {
    // The 09:00 occurrence is cancelled; the occurrence that stands was moved to the
    // afternoon and holds the same meeting, which is running now.
    const schedule = buildHomeSchedule(
      [
        wireEvent({ id: 'ev-cancelled', title: 'Cancelled sync', startAt: at(-300), endAt: at(-240), cancelledAt: '2026-12-06T12:00:00.000Z' }),
        wireEvent({ id: 'ev-standing', title: 'Standing sync', startAt: at(0), endAt: at(60), cancelledAt: null }),
      ],
      [],
      'me',
      'UTC',
      at(0).slice(0, 10)
    );

    const joined: string[] = [];
    render(
      <HomeSchedule
        today={schedule.today}
        upcoming={schedule.upcoming}
        liveMeetings={[{ id: MEETING_ID, title: 'Standing sync' }]}
        onOpen={() => {}}
        onJoin={(id) => joined.push(id)}
        onAll={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'Standing sync' })).toBeTruthy();
    expectAbsent(screen.queryByRole('heading', { name: 'Cancelled sync' }));
    fireEvent.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(joined).toEqual([MEETING_ID]);
    const rowTitle = screen.getByText('Cancelled sync');
    expect(rowTitle.className).toContain('line-through');
    expect(screen.getByText('Cancelled')).toBeTruthy();
  });

  it('marks the cancelled event on the focus card when only it holds the meeting', () => {
    const schedule = buildHomeSchedule(
      [wireEvent({ id: 'ev-cancelled', title: 'Cancelled sync', startAt: at(0), endAt: at(60), cancelledAt: '2026-12-06T12:00:00.000Z' })],
      [],
      'me',
      'UTC',
      at(0).slice(0, 10)
    );

    render(
      <HomeSchedule
        today={schedule.today}
        upcoming={schedule.upcoming}
        liveMeetings={[{ id: MEETING_ID, title: 'Cancelled sync' }]}
        onOpen={() => {}}
        onJoin={() => {}}
        onAll={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'Cancelled sync' })).toBeTruthy();
    const badge = screen.getByText('Cancelled');
    expect(badge.className).not.toContain('sr-only');
  });
});
