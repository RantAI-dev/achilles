import { describe, expect, it } from 'bun:test';
import { isListedMeeting } from '../state/listedMeetings';

describe('isListedMeeting', () => {
  it('lists instant and scheduled meetings and leaves calls out', () => {
    expect(isListedMeeting({ kind: 'instant' })).toBe(true);
    expect(isListedMeeting({ kind: 'scheduled' })).toBe(true);
    expect(isListedMeeting({ kind: 'call' })).toBe(false);
  });
});
