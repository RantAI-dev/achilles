import { describe, expect, it } from 'bun:test';
import { cancelledByLine, isCancelledEvent, liveEvents, type CancelledFields } from '../cancelledEvent';

const cancelled: CancelledFields = {
  cancelledAt: '2026-12-06T12:00:00.000Z',
  cancelledById: 'user-1',
  cancelledByDisplayName: 'Ada Lovelace',
};
const live: CancelledFields = { cancelledAt: null, cancelledById: null, cancelledByDisplayName: null };

describe('cancelledEvent helpers', () => {
  it('detects cancelled events and names who cancelled and when', () => {
    expect(isCancelledEvent(cancelled)).toBe(true);
    expect(isCancelledEvent(live)).toBe(false);
    expect(cancelledByLine(cancelled, 'UTC')).toBe('Cancelled by Ada Lovelace on Sun, Dec 6');
    expect(cancelledByLine(live, 'UTC')).toBeNull();
  });

  it('omits the name when cancelledByDisplayName is null', () => {
    expect(cancelledByLine({ ...cancelled, cancelledByDisplayName: null }, 'UTC')).toBe('Cancelled on Sun, Dec 6');
  });

  it('dates the cancellation in the viewer zone, not in UTC', () => {
    // 23:30 UTC on Fri 11 Dec is already Sat 12 Dec at 06:30 in Jakarta (UTC+7).
    const lateCancel: CancelledFields = { ...cancelled, cancelledAt: '2026-12-11T23:30:00.000Z' };
    expect(cancelledByLine(lateCancel, 'Asia/Jakarta')).toBe('Cancelled by Ada Lovelace on Sat, Dec 12');
    expect(cancelledByLine(lateCancel, 'UTC')).toBe('Cancelled by Ada Lovelace on Fri, Dec 11');
    expect(cancelledByLine(lateCancel, 'America/Los_Angeles')).toBe('Cancelled by Ada Lovelace on Fri, Dec 11');
  });

  it('keeps only live events for live-only consumers', () => {
    expect(liveEvents([{ id: 'a', ...live }, { id: 'b', ...cancelled }]).map((e) => e.id)).toEqual(['a']);
  });
});
