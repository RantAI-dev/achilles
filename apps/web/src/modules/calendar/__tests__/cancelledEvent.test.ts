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
    expect(cancelledByLine(cancelled)).toBe('Cancelled by Ada Lovelace on Sun, Dec 6');
    expect(cancelledByLine(live)).toBeNull();
  });

  it('omits the name when cancelledByDisplayName is null', () => {
    expect(cancelledByLine({ ...cancelled, cancelledByDisplayName: null })).toBe('Cancelled on Sun, Dec 6');
  });

  it('keeps only live events for live-only consumers', () => {
    expect(liveEvents([{ id: 'a', ...live }, { id: 'b', ...cancelled }]).map((e) => e.id)).toEqual(['a']);
  });
});
