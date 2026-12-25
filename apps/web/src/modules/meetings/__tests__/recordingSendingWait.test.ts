// The moment from which the page names a wait belongs to that wait only.
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { MediaSession } from '../../../api/media/mediaSession';
import { createSessionConsentState, resetLiveSessionConsent } from '../state/recordingConsentFlow';
import { holdSending } from '../state/recordingSendingWait';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

const session = { pauseSending: async () => {}, resumeSending: async () => {} } as unknown as MediaSession;

function wait() {
  const consent = createSessionConsentState();
  const hold = holdSending(session, consent, { connectionId: 'PA_1', recordingId: 'rec-1' });
  return { consent, hold, timesDrawn: () => consent.roomCheck.version };
}

describe('the moment from which a wait is named', () => {
  it('comes while the wait lasts', () => {
    const { hold, timesDrawn } = wait();
    const before = timesDrawn();
    jest.advanceTimersByTime(1000);
    expect([hold.isLong, timesDrawn() - before]).toEqual([true, 1]);
  });

  it('does not come once the wait has ended', async () => {
    const { hold, timesDrawn } = wait();
    await hold.release();
    const before = timesDrawn();
    jest.advanceTimersByTime(1000);
    expect([hold.isLong ?? false, timesDrawn() - before]).toEqual([false, 0]);
  });

  it('does not come in the next visit', () => {
    const { consent, hold, timesDrawn } = wait();
    resetLiveSessionConsent(consent);
    const before = timesDrawn();
    jest.advanceTimersByTime(1000);
    expect([hold.isLong ?? false, timesDrawn() - before]).toEqual([false, 0]);
  });
});
