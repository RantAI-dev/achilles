// A meeting that is still running behind a cancelled event stays in Home's live widget with its
// Join action and in the header count until the meeting ends. The schedule rows come from
// `buildHomeSchedule`, so the meeting link surviving a cancel is part of what is pinned here.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { EventResponse } from '../../../api/clients/calendar';
import { homeMeetingsTodayCount } from '../homeMeetingCount';
import { HomeSchedule } from '../HomeSide';
import { buildHomeSchedule } from '../useHomeSchedule';

afterEach(() => cleanup());

const MEETING_ID = 'mtg-cancelled-live';

function wireEvent(startAt: string, endAt: string): EventResponse {
  return {
    id: 'ev-cancelled',
    title: 'Cancelled sync',
    description: '',
    location: '',
    layer: 'personal',
    color: 'blue',
    isAllDay: false,
    startAt,
    endAt,
    startLocal: startAt.slice(0, 19),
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
    cancelledAt: '2026-12-06T12:00:00.000Z',
    cancelledById: 'me',
    cancelledByDisplayName: 'Ada',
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
    const schedule = buildHomeSchedule([wireEvent(startAt, endAt)], [], 'me', 'UTC', todayIso);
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
    expect(screen.queryByRole('button', { name: 'Join meeting' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Cancelled sync' })).toBeNull();
    expect(homeMeetingsTodayCount(schedule.today, [])).toBe(0);

    // The meeting is running behind the cancelled event: the focus card carries it, once.
    view.rerender(<HomeSchedule {...props([{ id: MEETING_ID, title: 'Cancelled sync' }])} />);
    expect(screen.getByRole('heading', { name: 'Cancelled sync' })).toBeTruthy();
    expect(screen.getAllByText('Cancelled sync')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(joined).toEqual([MEETING_ID]);
    expect(homeMeetingsTodayCount(schedule.today, [{ id: MEETING_ID }])).toBe(1);

    // The meeting has ended: no Join, no focus, no count; the cancelled row remains.
    view.rerender(<HomeSchedule {...props([])} />);
    expect(screen.queryByRole('button', { name: 'Join meeting' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Cancelled sync' })).toBeNull();
    expect(screen.getByText('Cancelled sync').className).toContain('line-through');
    expect(screen.getByText('Cancelled')).toBeTruthy();
    expect(homeMeetingsTodayCount(schedule.today, [])).toBe(0);
  });
});
