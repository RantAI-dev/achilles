import { describe, expect, it } from 'bun:test';
import { callEndedLine, formatCallDuration } from '../callLabels';

describe('formatCallDuration', () => {
  it('shows m:ss under an hour and h:mm:ss from one hour up', () => {
    expect(formatCallDuration(252_000)).toBe('4:12');
    expect(formatCallDuration(9_000)).toBe('0:09');
    expect(formatCallDuration(3_723_000)).toBe('1:02:03');
  });
});

describe('callEndedLine', () => {
  const answered = '2026-12-08T09:00:00.000Z';
  const ended = '2026-12-08T09:04:12.000Z';

  it('shows the duration from answer to end when the call completed', () => {
    expect(callEndedLine({ answeredAt: answered, endedAt: ended }, 'completed')).toBe('Call ended · 4:12');
  });

  it('says only "Call ended" when a completed call has no answer time', () => {
    expect(callEndedLine({ answeredAt: null, endedAt: ended }, 'completed')).toBe('Call ended');
  });

  it('names the outcome for missed, declined and cancelled calls', () => {
    const none = { answeredAt: null, endedAt: null };
    expect(callEndedLine(none, 'missed')).toBe('No answer');
    expect(callEndedLine(none, 'declined')).toBe('Declined');
    expect(callEndedLine(none, 'cancelled')).toBe('Cancelled');
  });

  it('falls back to "Call ended" when the reason is unknown', () => {
    expect(callEndedLine({ answeredAt: null, endedAt: null }, null)).toBe('Call ended');
  });
});
