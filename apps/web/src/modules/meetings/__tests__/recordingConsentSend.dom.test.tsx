import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../api/__tests__/fakeSocket';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { createHarness, HOST_ID, makeActiveRec, makeMeeting, wsRec } from './recordingConsentHarness';

const reset = () => {
  resetRecordingConsent();
  resetRecordingConsentSend();
};
const click = (name: string) => userEvent.setup().click(screen.getByRole('button', { name }));
const text = (id: string) => screen.getByTestId(id).textContent;
const settle = () => act(async () => { await tick(); await tick(); });

async function joinAndStay(h: ReturnType<typeof createHarness>) {
  await h.openSocket();
  await click('Join');
  await waitFor(() => expect(text('prompt-reason')).toBe('pre_join'));
  await click('Stay');
  await waitFor(() => expect(text('phase')).toBe('connected'));
  await settle();
}

const recorded = () => makeMeeting({ activeRecording: makeActiveRec('rec-1') });
const rows = (h: ReturnType<typeof createHarness>) =>
  h.getConsentCalls().map((c) => [c.path.split('/')[5], c.connectionId, c.decision, c.revision]);

describe('the page sends the answer to the recording notice', () => {
  beforeEach(reset);
  afterEach(() => { cleanup(); reset(); });

  it('sends nothing before the answer, then one stay for the connection after a late join', async () => {
    const h = createHarness({ meeting: recorded(), connectionId: 'PA_1' });
    await h.openSocket();
    await click('Join');
    await waitFor(() => expect(text('prompt-reason')).toBe('pre_join'));
    expect(h.getConsentCalls()).toHaveLength(0);
    await click('Stay');
    await waitFor(() => expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1]]));
    expect(h.getConsentCalls()[0]!.path).toBe('/v1/meetings/meeting-1/recordings/rec-1/consent');
    h.stop();
  });

  it('sends nothing again and asks nobody when the same connection resumes', async () => {
    const h = createHarness({ meeting: recorded(), connectionId: 'PA_1' });
    await joinAndStay(h);
    await act(async () => { h.getLastSession()!.emitPatch({ connection: 'reconnecting' }); });
    await act(async () => { h.getLastSession()!.emitPatch({ connection: 'connected', reconnectEpoch: 1 }); });
    await settle();
    expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1]]);
    expect(text('prompt-reason')).toBe('none');
    h.stop();
  });

  it('sends the stay again for a new connection id without asking', async () => {
    const h = createHarness({ meeting: recorded(), connectionId: 'PA_1' });
    await joinAndStay(h);
    await act(async () => { h.getLastSession()!.emitPatch({ connectionId: 'PA_2', reconnectEpoch: 1 }); });
    await waitFor(() => expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1], ['rec-1', 'PA_2', 'stay', 1]]));
    expect(text('prompt-reason')).toBe('none');
    h.stop();
  });

  it('asks again on a fresh page and sends nothing until it has an answer', async () => {
    const first = createHarness({ meeting: recorded(), connectionId: 'PA_1' });
    await joinAndStay(first);
    first.stop();
    cleanup();
    reset();
    const second = createHarness({ meeting: recorded(), connectionId: 'PA_9' });
    await second.openSocket();
    await click('Join');
    await waitFor(() => expect(text('prompt-reason')).toBe('pre_join'));
    await settle();
    expect(second.getConsentCalls()).toHaveLength(0);
    second.stop();
  });

  it('keeps a stay chosen before there is a connection id and sends it when there is one', async () => {
    const h = createHarness({ meeting: recorded() });
    await joinAndStay(h);
    expect(h.getConsentCalls()).toHaveLength(0);
    await act(async () => { h.getLastSession()!.emitPatch({ connectionId: 'PA_1' }); });
    await waitFor(() => expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1]]));
    h.stop();
  });

  it('sends no stay that was chosen before there was a recording id, and asks when there is one', async () => {
    const h = createHarness({ meeting: makeMeeting(), connectionId: 'PA_1' });
    await h.openSocket();
    await click('Join');
    await waitFor(() => expect(text('phase')).toBe('connected'));
    await act(async () => { h.getLastSession()!.emitPatch({ isRecording: true }); });
    await waitFor(() => expect(text('prompt-reason')).toBe('live_start'));
    await click('Stay');
    await settle();
    expect(h.getConsentCalls()).toHaveLength(0);
    await h.receiveWs(wsRec('ev-1', 'rec-1', 'recording'));
    await waitFor(() => expect(text('prompt-id')).toBe('rec-1'));
    await settle();
    expect(h.getConsentCalls()).toHaveLength(0);
    await click('Stay');
    await waitFor(() => expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1]]));
    h.stop();
  });

  it('sends nothing for a new recording while its notice is open, and never the old answer', async () => {
    const h = createHarness({ meeting: makeMeeting(), connectionId: 'PA_1' });
    await h.openSocket();
    await click('Join');
    await waitFor(() => expect(text('phase')).toBe('connected'));
    await h.receiveWs(wsRec('ev-1', 'rec-1', 'recording'));
    await waitFor(() => expect(text('prompt-id')).toBe('rec-1'));
    await click('Stay');
    await waitFor(() => expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1]]));
    await h.receiveWs(wsRec('ev-2', 'rec-1', 'processing', '2026-12-14T10:02:00.000Z'));
    await h.receiveWs(
      wsRec('ev-3', 'rec-2', 'recording', '2026-12-14T10:03:00.000Z', { startedAt: '2026-12-14T10:03:00.000Z' })
    );
    await waitFor(() => expect(text('prompt-id')).toBe('rec-2'));
    await act(async () => { h.getLastSession()!.emitPatch({ connectionId: 'PA_2' }); });
    await settle();
    expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1]]);
    await click('Stay');
    await waitFor(() => expect(rows(h)).toEqual([['rec-1', 'PA_1', 'stay', 1], ['rec-2', 'PA_2', 'stay', 1]]));
    h.stop();
  });

  it('starts with the connection id of the host and sends the next connection without asking', async () => {
    const h = createHarness({ meeting: makeMeeting(), currentUserId: HOST_ID, isHost: true, connectionId: 'PA_1' });
    await h.openSocket();
    await click('Join');
    await waitFor(() => expect(text('phase')).toBe('connected'));
    await click('StartRec');
    await waitFor(() => expect(text('effective-id')).toBe('rec-host-own'));
    await settle();
    expect(h.getStartBodies()).toEqual([{ connectionId: 'PA_1' }]);
    expect(h.getConsentCalls()).toHaveLength(0);
    expect(text('prompt-reason')).toBe('none');
    await act(async () => { h.getLastSession()!.emitPatch({ connectionId: 'PA_2', reconnectEpoch: 1 }); });
    await waitFor(() => expect(rows(h)).toEqual([['rec-host-own', 'PA_2', 'stay', 1]]));
    h.stop();
  });

  it('sends no connection id when the host has no media session, and then asks the host too', async () => {
    const h = createHarness({ meeting: makeMeeting(), currentUserId: HOST_ID, isHost: true, connectionId: 'PA_1' });
    await h.openSocket();
    await click('StartRec');
    await waitFor(() => expect(text('effective-id')).toBe('rec-host-own'));
    expect(h.getStartBodies()).toEqual([{}]);
    await click('Join');
    await waitFor(() => expect(text('prompt-reason')).toBe('pre_join'));
    expect(h.getConsentCalls()).toHaveLength(0);
    h.stop();
  });

  it('says so, keeps the devices on and writes nothing to the console when the row cannot be stored', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => spyOn(console, m));
    for (const failure of [new ApiError({ status: 404, code: 'not_found', message: 'gone' }), new Error('offline')]) {
      const h = createHarness({
        meeting: recorded(),
        connectionId: 'PA_1',
        onConsent: () => { throw failure; },
      });
      await joinAndStay(h);
      expect(h.getConsentCalls()).toHaveLength(1);
      expect(text('error')).toBe('');
      expect(text('prompt-reason')).toBe('none');
      expect(text('local-mic')).toBe('true');
      // A refusal is final. A try without an answer is repeated first (recordingSameNotice).
      expect(screen.queryByRole('alert')?.textContent ?? null).toBe(
        failure instanceof ApiError ? 'We could not confirm your answer. You are still in the meeting and may be recorded, but you may also be missing from the recording.' : null
      );
      h.stop();
      cleanup();
      reset();
    }
    const written = spies.flatMap((s) => s.mock.calls).map((args) => String(args));
    expect(written.filter((line) => /PA_1|consent|stay|withdraw/i.test(line))).toEqual([]);
    for (const spy of spies) spy.mockRestore();
  });
});
