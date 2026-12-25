// A withdrawal belongs to the connection it was made on: it holds back that Stay only, also after the page has left it.
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import {
  getConnectionConsent, hasOpenWithdrawal, hasWithdrawn, observeConnection, resetRecordingConsentSend, stayAfterWithdrawal,
  syncConsent, withdrawConsent, type ConsentTarget,
} from '../state/recordingConsentSend';
import { hasRecordingConsent, markRecordingConsented, resetRecordingConsent } from '../state/recordingState';

interface Row { connectionId: string; decision: 'stay' | 'withdraw'; revision: number }
type Answer = (row: Row) => Row;

const stored: Answer = (row) => row;
const unreachable: Answer = () => { throw new Error('offline'); };
const fail = (code: 'conflict' | 'recording_withdrawal_not_supported'): Answer => () => {
  throw new ApiError({ status: 409, code, message: 'refused' });
};

/** A server that stores every Stay and answers the withdrawals of each connection as told. */
function server() {
  const sent: string[] = [];
  const withdrawals = new Map<string, Answer>();
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const row = req.body as Row;
      sent.push(`${row.connectionId} ${row.decision}:${row.revision}`);
      const answer = row.decision === 'withdraw' ? (withdrawals.get(row.connectionId) ?? stored) : stored;
      return { ...answer(row), decidedAt: '2026-12-14T10:00:00.000Z' } as T;
    },
  };
  const target = (connectionId: string): ConsentTarget => ({ transport, meetingId: 'm-1', recordingId: 'rec-1', connectionId });
  return { sent, target, withdrawalsOf: (id: string, answer: Answer) => { withdrawals.set(id, answer); } };
}

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const pass = async (ms: number) => { jest.advanceTimersByTime(ms); await flush(); };
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
const agree = () => markRecordingConsented('rec-1', 'm-1');
beforeEach(() => { jest.useFakeTimers(); reset(); agree(); });
afterEach(() => { reset(); jest.useRealTimers(); });

/** What the page does on every render. */
async function render(target: ConsentTarget | null) {
  observeConnection('m-1', target?.connectionId ?? null);
  syncConsent('m-1', target, 0);
  await flush();
}

/** On PA_1 the person agreed and then withdrew, and the server has not answered that yet. */
async function withdrawingOnFirst(answer: Answer = unreachable) {
  const s = server();
  s.withdrawalsOf('PA_1', answer);
  await render(s.target('PA_1'));
  const turnedOff: string[] = [];
  const outcome = withdrawConsent(s.target('PA_1'), async () => { turnedOff.push('PA_1'); });
  await flush();
  expect([s.sent, hasOpenWithdrawal('rec-1')]).toEqual([['PA_1 stay:1', 'PA_1 withdraw:2'], true]);
  return { ...s, outcome, turnedOff };
}

const ends = [
  ['stored', stored], ['not stored', fail('conflict')], ['unreachable', unreachable],
  ['not supported', fail('recording_withdrawal_not_supported')],
] as const;

describe('a withdrawal under way on a connection that the page has left', () => {
  for (const next of ['PA_2', null]) {
    it(`makes the notice ask again, once (next connection: ${next ?? 'none'})`, async () => {
      const { sent, target } = await withdrawingOnFirst();
      await render(next && target(next));
      expect([hasRecordingConsent('rec-1'), hasOpenWithdrawal('rec-1')]).toEqual([false, false]);
      expect(sent.filter((row) => row.startsWith('PA_2'))).toEqual([]);
      agree();
      for (let i = 0; i < 3; i += 1) await render(target('PA_2'));
      expect(hasRecordingConsent('rec-1')).toBe(true);
    });
  }

  for (const [name, answer] of ends) {
    it(`leaves the Stay of the next connection as it is when it ends (${name})`, async () => {
      const { sent, target, withdrawalsOf, outcome, turnedOff } = await withdrawingOnFirst();
      await render(null);
      agree();
      await render(target('PA_2'));
      expect(sent.slice(2)).toEqual(['PA_2 stay:1']);
      const before = turnedOff.length;
      withdrawalsOf('PA_1', answer);
      await pass(1_000);
      expect(sent.slice(3)).toEqual(['PA_1 withdraw:2']);
      await pass(4_000);
      await render(target('PA_2'));
      await pass(60_000);
      expect([await outcome, turnedOff.length - before]).toEqual([null, 0]);
      expect([hasRecordingConsent('rec-1'), hasOpenWithdrawal('rec-1')]).toEqual([true, false]);
      expect(getConnectionConsent('rec-1', 'PA_2')).toEqual({
        notStored: false, mayBeStored: false, isStoring: false, isWithdrawing: false, withdrawFailure: null, isStopped: false,
      });
      expect(sent.filter((row) => row.startsWith('PA_2'))).toEqual(['PA_2 stay:1']);
      expect(hasWithdrawn('rec-1')).toBe(name === 'stored');
    });

    // Without an answer it does not end within the time of this test.
    if (answer === unreachable) continue;
    it(`leaves a withdrawal of the next connection as it is when it ends (${name})`, async () => {
      const { sent, target, withdrawalsOf } = await withdrawingOnFirst();
      await render(null);
      agree();
      await render(target('PA_2'));
      await pass(500);
      withdrawalsOf('PA_2', unreachable);
      void withdrawConsent(target('PA_2'), async () => {});
      await flush();
      withdrawalsOf('PA_1', answer);
      await pass(500);
      expect(sent.slice(3)).toEqual(['PA_2 withdraw:2', 'PA_1 withdraw:2']);
      await render(target('PA_2'));
      expect([hasOpenWithdrawal('rec-1'), getConnectionConsent('rec-1', 'PA_2').isWithdrawing]).toEqual([true, true]);
      expect(sent.filter((row) => row.startsWith('PA_2 stay'))).toEqual(['PA_2 stay:1']);
    });
  }
});

describe('the page is back on the connection of a withdrawal under way', () => {
  it('sends the new Stay once that withdrawal has its answer', async () => {
    const { sent, target, withdrawalsOf } = await withdrawingOnFirst();
    await render(null);
    agree();
    await render(target('PA_1'));
    expect(sent.slice(2)).toEqual([]);
    withdrawalsOf('PA_1', stored);
    await pass(1_000);
    await render(target('PA_1'));
    expect(sent.slice(2)).toEqual(['PA_1 withdraw:2', 'PA_1 stay:3']);
    expect(hasRecordingConsent('rec-1')).toBe(true);
  });
});

describe('staying after a withdrawal that was not stored', () => {
  it('goes by the withdrawal of its own connection', async () => {
    const { sent, target, withdrawalsOf } = await withdrawingOnFirst();
    await render(null);
    agree();
    await render(target('PA_2'));
    withdrawalsOf('PA_2', fail('conflict'));
    expect(await withdrawConsent(target('PA_2'), async () => {})).toBe('failed');
    expect(await stayAfterWithdrawal(target('PA_1'))).toBe(false);
    expect(await stayAfterWithdrawal(target('PA_2'))).toBe(true);
    expect(sent.slice(2)).toEqual(['PA_2 stay:1', 'PA_2 withdraw:2', 'PA_2 stay:3']);
    expect([hasOpenWithdrawal('rec-1'), hasRecordingConsent('rec-1')]).toEqual([false, true]);
  });
});
