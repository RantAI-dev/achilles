// The list regroups when an occurrence starts or ends, not only when the data or the day change.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { EventResponse } from '../../../api/clients/calendar';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { useOccurrenceBoundary } from '../state/meetingSchedule';

afterEach(cleanup);

const MEETINGS = [{ id: 'standup', calendarEventId: null } as MeetingResponse];
const occurrence = (startMs: number, endMs: number) =>
  [{ id: 'e1', seriesId: null, isAllDay: false, cancelledAt: null, startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString(), conference: { provider: 'achilles', meetingId: 'standup' } }] as EventResponse[];

describe('regrouping the meetings list', () => {
  it('ticks when a running occurrence ends, and again when the next one starts', async () => {
    const now = Date.now();
    const events = [...occurrence(now - 60_000, now + 30), ...occurrence(now + 120, now + 60_000).map((e) => ({ ...e, id: 'e2' }))];
    const { result } = renderHook(() => useOccurrenceBoundary(MEETINGS, events));
    expect(result.current).toBe(0);
    await waitFor(() => expect(result.current).toBe(1), { timeout: 1000 });
    await waitFor(() => expect(result.current).toBe(2), { timeout: 1000 });
  });

  it('stays still when no occurrence starts or ends later', async () => {
    const now = Date.now();
    const { result } = renderHook(() => useOccurrenceBoundary(MEETINGS, occurrence(now - 120_000, now - 60_000)));
    await new Promise((r) => setTimeout(r, 200));
    expect(result.current).toBe(0);
  });
});
