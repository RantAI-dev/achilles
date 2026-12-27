// A delivery that waits for its next try ends when it is dropped, and sends nothing more.
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { Transport, TransportRequest } from '../../../api/http';
import {
  resetRecordingConsentSend, stayAfterWithdrawal, syncConsent, withdrawConsent, type ConsentTarget,
} from '../state/recordingConsentSend';
import { markRecordingConsented, resetRecordingConsent } from '../state/recordingState';

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const PENDING = 'pending';
/** What the promise has settled with by now. */
async function outcomeOf(promise: Promise<unknown>): Promise<unknown> {
  await flush();
  return Promise.race([promise, Promise.resolve(PENDING)]);
}

function offline() {
  const sent: string[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const { decision, revision } = req.body as { decision: string; revision: number };
      sent.push(`${decision}:${revision}`);
      throw new Error('offline');
    },
  };
  const target: ConsentTarget = { transport, meetingId: 'm-1', recordingId: 'rec-1', connectionId: 'PA_1' };
  return { sent, target };
}

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); reset(); markRecordingConsented('rec-1', 'm-1'); });
afterEach(() => { reset(); jest.useRealTimers(); });

const pass = async (ms: number) => { jest.advanceTimersByTime(ms); await flush(); };

describe('a delivery that is dropped while it waits for its next try', () => {
  it('ends for a withdrawal when the page is reset', async () => {
    const { sent, target } = offline();
    const withdrawal = withdrawConsent(target, async () => {});
    expect(await outcomeOf(withdrawal)).toBe(PENDING);
    resetRecordingConsentSend();
    expect(await outcomeOf(withdrawal)).toBe(null);
    await pass(60_000);
    expect(sent).toEqual(['withdraw:1']);
  });

  it('ends for a Stay when the person withdraws after all', async () => {
    const { sent, target } = offline();
    syncConsent('m-1', target, 0);
    const first = withdrawConsent(target, async () => {});
    await flush();
    for (const ms of [1_000, 4_000]) await pass(ms);
    expect(await outcomeOf(first)).toBe('failed');
    const stay = stayAfterWithdrawal(target);
    expect(await outcomeOf(stay)).toBe(PENDING);
    void withdrawConsent(target, async () => {});
    expect(await outcomeOf(stay)).toBe(false);
    await pass(1_000);
    await pass(4_000);
    await pass(60_000);
    expect(sent.filter((row) => row.startsWith('stay'))).toEqual(['stay:1', 'stay:3']);
  });
});
