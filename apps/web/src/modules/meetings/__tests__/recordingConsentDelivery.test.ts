import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import {
  getConnectionConsent,
  noteHostStart,
  resetRecordingConsentSend,
  retryStay,
  syncConsent,
  withdrawConsent,
  type ConsentTarget,
} from '../state/recordingConsentSend';
import { markRecordingConsented, resetRecordingConsent } from '../state/recordingState';

interface Row { connectionId: string; decision: 'stay' | 'withdraw'; revision: number }
type Answer = (row: Row, callNumber: number) => Partial<Row> | Error;

function fakeTransport(answer: Answer = (row) => row) {
  const sent: Row[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const row = req.body as Row;
      sent.push(row);
      const result = answer(row, sent.length);
      if (result instanceof Error) throw result;
      return { ...row, ...result, decidedAt: '2026-12-14T10:00:00.000Z' } as T;
    },
  };
  return { transport, sent, revisions: () => sent.map((r) => `${r.decision}:${r.revision}`) };
}

const target = (transport: Transport, connectionId = 'PA_1'): ConsentTarget => ({
  transport, meetingId: 'm-1', recordingId: 'rec-1', connectionId,
});
const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const advance = async (ms: number) => { jest.advanceTimersByTime(ms); await flush(); };
const state = (connectionId = 'PA_1') => getConnectionConsent('rec-1', connectionId);
const refusal = (status: number, code: 'not_found' | 'conflict' | 'recording_not_active') =>
  new ApiError({ status, code, message: 'refused' });

describe('delivery of one connection answer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetRecordingConsent();
    resetRecordingConsentSend();
    markRecordingConsented('rec-1', 'm-1');
  });
  afterEach(() => {
    resetRecordingConsent();
    resetRecordingConsentSend();
    jest.useRealTimers();
  });

  it('tries three times with growing waits, then once more after the next reconnect with no older revision', async () => {
    const f = fakeTransport((row) => (row.revision === 1 ? new Error('offline') : row));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    expect(f.sent).toHaveLength(1);
    await advance(999);
    expect(f.sent).toHaveLength(1);
    await advance(1);
    expect(f.sent).toHaveLength(2);
    await advance(3999);
    expect(f.sent).toHaveLength(2);
    await advance(1);
    expect(f.revisions()).toEqual(['stay:1', 'stay:1', 'stay:1']);
    expect(state().notStored).toBe(true);
    await advance(60_000);
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    expect(f.sent).toHaveLength(3);
    syncConsent('m-1', target(f.transport), 1);
    await flush();
    expect(f.revisions().slice(3)).toEqual(['stay:2']);
    expect(state().notStored).toBe(false);
  });

  it('stops on 404 and on 409, also after a reconnect', async () => {
    for (const error of [refusal(404, 'not_found'), refusal(409, 'conflict'), refusal(409, 'recording_not_active')]) {
      resetRecordingConsentSend();
      const f = fakeTransport(() => error);
      syncConsent('m-1', target(f.transport), 0);
      await flush();
      await advance(60_000);
      syncConsent('m-1', target(f.transport), 1);
      await flush();
      expect(f.sent).toHaveLength(1);
      expect(state().notStored).toBe(true);
    }
  });

  it('counts revisions per connection from 1 and continues from a higher answered revision', async () => {
    const f = fakeTransport((row, n) => (n === 1 ? { ...row, revision: 7 } : row));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    syncConsent('m-1', target(f.transport, 'PA_2'), 1);
    await flush();
    await withdrawConsent(target(f.transport), async () => {});
    expect(f.sent.map((r) => `${r.connectionId}:${r.revision}`)).toEqual(['PA_1:1', 'PA_2:1', 'PA_1:8']);
  });

  it('counts the stored answer of the host start as revision 1', async () => {
    const f = fakeTransport();
    noteHostStart('rec-1', 'PA_1');
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    expect(f.sent).toHaveLength(0);
    await withdrawConsent(target(f.transport), async () => {});
    expect(f.revisions()).toEqual(['withdraw:2']);
  });

  it('sends a stay again above a stored withdrawal, at most three times', async () => {
    const f = fakeTransport((row) => ({ decision: 'withdraw', revision: row.revision + 4 }));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    expect(f.revisions()).toEqual(['stay:1', 'stay:6', 'stay:11', 'stay:16']);
    expect(state().notStored).toBe(true);
  });

  it('never sends a stay above revision 1,000,000', async () => {
    const f = fakeTransport(() => ({ decision: 'withdraw', revision: 1_000_000 }));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    expect(f.revisions()).toEqual(['stay:1']);
    expect(state().notStored).toBe(true);
    retryStay(target(f.transport));
    await flush();
    expect(f.sent).toHaveLength(1);
    expect(state().notStored).toBe(true);
  });

  it('keeps saying not stored while it tries again, until a row is stored', async () => {
    let offline = true;
    const f = fakeTransport((row) => (offline ? refusal(409, 'conflict') : row));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    retryStay(target(f.transport));
    expect(state().notStored).toBe(true);
    await flush();
    offline = false;
    retryStay(target(f.transport));
    await flush();
    expect(state().notStored).toBe(false);
    expect(f.revisions()).toEqual(['stay:1', 'stay:2', 'stay:3']);
  });

  it('sends no older stay after a withdrawal, also with a retry waiting', async () => {
    const f = fakeTransport((row) => (row.decision === 'stay' ? new Error('offline') : row));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    await withdrawConsent(target(f.transport), async () => {});
    await advance(60_000);
    syncConsent('m-1', target(f.transport), 1);
    await flush();
    expect(f.revisions()).toEqual(['stay:1', 'withdraw:2']);
  });

  it('keeps the failure of a Stay that a withdrawal dropped out of what is known about the row', async () => {
    let failStay = (_reason: Error): void => {};
    const sent: Row[] = [];
    const transport: Transport = {
      request<T>(req: TransportRequest): Promise<T> {
        const row = req.body as Row;
        sent.push(row);
        if (sent.length === 1) return new Promise<T>((_resolve, reject) => { failStay = reject; });
        if (row.decision === 'stay') return Promise.reject(refusal(409, 'conflict'));
        return Promise.resolve({ ...row, decidedAt: '2026-12-14T10:00:00.000Z' } as T);
      },
    };
    syncConsent('m-1', target(transport), 0);
    await flush();
    void withdrawConsent(target(transport), async () => {});
    await flush();
    expect(sent.map((r) => `${r.decision}:${r.revision}`)).toEqual(['stay:1', 'withdraw:2']);
    failStay(new Error('offline'));
    await flush();
    expect(state().mayBeStored).toBe(false);
    // A Stay after it that the server turns down is known not to be stored.
    markRecordingConsented('rec-1', 'm-1');
    retryStay(target(transport));
    await flush();
    expect([state().notStored, state().mayBeStored]).toEqual([true, false]);
  });

  it('keeps what a later Stay left open when the answer to a Stay that was dropped comes late', async () => {
    let answerFirst = (_row: unknown): void => {};
    const sent: Row[] = [];
    const transport: Transport = {
      request<T>(req: TransportRequest): Promise<T> {
        const row = req.body as Row;
        sent.push(row);
        if (sent.length === 1) return new Promise<T>((resolve) => { answerFirst = resolve as (row: unknown) => void; });
        if (row.decision === 'stay') return Promise.reject(new Error('offline'));
        return Promise.resolve({ ...row, decidedAt: '2026-12-14T10:00:00.000Z' } as T);
      },
    };
    syncConsent('m-1', target(transport), 0);
    await flush();
    void withdrawConsent(target(transport), async () => {});
    await flush();
    markRecordingConsented('rec-1', 'm-1');
    retryStay(target(transport));
    // One wait after the other, because each try sets the next one.
    for (const ms of [0, 1_000, 4_000]) await advance(ms);
    expect(sent.map((r) => `${r.decision}:${r.revision}`)).toEqual(['stay:1', 'withdraw:2', 'stay:3', 'stay:3', 'stay:3']);
    expect([state().notStored, state().mayBeStored]).toEqual([true, true]);
    answerFirst({ connectionId: 'PA_1', decision: 'withdraw', revision: 2, decidedAt: '2026-12-14T10:00:00.000Z' });
    await flush();
    expect([state().notStored, state().mayBeStored]).toEqual([true, true]);
  });

  it('drops a waiting retry when the page leaves the connection', async () => {
    const f = fakeTransport(() => new Error('offline'));
    syncConsent('m-1', target(f.transport), 0);
    await flush();
    syncConsent('m-1', null, 0);
    await advance(60_000);
    expect(f.sent).toHaveLength(1);
  });

  it('aborts a request after ten seconds without an answer, and none that was answered', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const transport: Transport = {
      request<T>(req: TransportRequest): Promise<T> {
        signals.push(req.signal);
        return signals.length === 1 ? new Promise<T>(() => {}) : Promise.resolve({ ...(req.body as Row), decidedAt: '' } as T);
      },
    };
    syncConsent('m-1', target(transport), 0);
    await advance(9_999);
    expect(signals.map((s) => s?.aborted)).toEqual([false]);
    await advance(1);
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
    await advance(1_000);
    await advance(60_000);
    expect(signals.map((s) => s?.aborted)).toEqual([true, false]);
    expect(state().notStored).toBe(false);
  });
});
