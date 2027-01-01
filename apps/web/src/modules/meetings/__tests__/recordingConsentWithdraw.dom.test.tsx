import { afterEach, beforeEach, describe, expect, it as test } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../api/__tests__/fakeSocket';
import { ApiError } from '../../../api/errors';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { buildConsentPrompt } from '../state/recordingConsentFlow';
import { resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall, createHarness, makeActiveRec, makeMeeting, type ConsentCall } from './recordingConsentHarness';

const WITHDRAW = 'Withdraw consent';
const FAILED = /Could not withdraw your consent\. Please try again\./;
const CANNOT_WITHDRAW =
  'Could not withdraw your consent. Your microphone, camera and screen share are not being sent. Leave the meeting if you no longer want to be recorded.';
const TURNED_OFF = /Your microphone, camera and screen share are not being sent\./;
const NOT_STORED = 'Your answer could not be stored, so you are not being recorded.';

const it = alsoBesideCall(test);
const reset = () => {
  resetRecordingConsent();
  resetRecordingConsentSend();
};
const click = (name: string) => userEvent.setup().click(screen.getByRole('button', { name }));
const text = (id: string) => screen.getByTestId(id).textContent;
const settle = () => act(async () => { await tick(); await tick(); });
const shown = (query: string | RegExp) => screen.queryByText(query) !== null;
const button = (name: string) => screen.queryByRole('button', { name }) !== null;
const sent = (h: ReturnType<typeof createHarness>) =>
  h.getConsentCalls().map((c) => `${c.connectionId}:${c.decision}:${c.revision}`);

const meetingWith = (isConsentEnforced: boolean | undefined) =>
  makeMeeting({ activeRecording: { ...makeActiveRec('rec-1'), isConsentEnforced: isConsentEnforced as boolean, isOptIn: isConsentEnforced as boolean } });

async function connected(
  isConsentEnforced: boolean | undefined,
  onConsent?: (call: ConsentCall, n: number) => unknown
) {
  const meeting = meetingWith(isConsentEnforced);
  const h = createHarness({
    meeting, connectionId: 'PA_1', onConsent,
    onJoin: () => ({
      serverUrl: 'wss://livekit.local', roomName: 'room', token: 'tok-1', identity: 'user-1-id',
      expiresAt: '2026-12-14T11:00:00.000Z', activeRecording: meeting.activeRecording,
    }),
  });
  await h.openSocket();
  await click('Join');
  await waitFor(() => expect(text('prompt-reason')).toBe('pre_join'));
  await click('Stay');
  await waitFor(() => expect(text('phase')).toBe('connected'));
  await act(async () => { await h.getLastSession()!.setScreenShare(true); });
  await settle();
  return h;
}

const devices = () => [text('local-mic'), text('local-cam'), text('local-screen')];
const answer = (call: ConsentCall) => ({ ...call, decidedAt: '2026-12-14T10:00:00.000Z' });
const refuse = (status: number, code: 'conflict' | 'recording_withdrawal_not_supported') => () => {
  throw new ApiError({ status, code, message: 'refused' });
};

describe('taking consent back', () => {
  beforeEach(reset);
  afterEach(() => { cleanup(); reset(); });

  it('offers no withdrawal while the flag is false or missing', async () => {
    for (const flag of [false, undefined]) {
      const h = await connected(flag);
      expect(button(WITHDRAW)).toBe(false);
      h.stop();
      cleanup();
      reset();
    }
  });

  it('sends the withdrawal, leaves the devices as they are and shows the notice again', async () => {
    const h = await connected(true);
    expect(button(WITHDRAW)).toBe(true);
    expect(shown(/what was recorded before you withdraw stays in the recording/i)).toBe(true);
    await click(WITHDRAW);
    await waitFor(() => expect(text('prompt-reason')).toBe('live_start'));
    expect(sent(h)).toEqual(['PA_1:stay:1', 'PA_1:withdraw:2']);
    expect(devices()).toEqual(['true', 'true', 'true']);
    expect(text('after-withdrawal')).toBe('true');
    expect(button(WITHDRAW)).toBe(false);
    await click('Stay');
    await waitFor(() => expect(sent(h)).toEqual(['PA_1:stay:1', 'PA_1:withdraw:2', 'PA_1:stay:3']));
    expect(devices()).toEqual(['true', 'true', 'true']);
    h.stop();
  });

  it('says in the notice that what was recorded before stays in the recording', () => {
    const prompt = buildConsentPrompt('rec-1', 'live_start');
    const line = 'What was recorded before you withdrew stays in the recording.';
    const view = render(<RecordingConsentDialog prompt={prompt} onStay={() => {}} onLeave={() => {}} />);
    expect(shown(line)).toBe(false);
    view.rerender(<RecordingConsentDialog prompt={prompt} afterWithdrawal onStay={() => {}} onLeave={() => {}} />);
    expect(shown(line)).toBe(true);
  });

  it('turns the devices off and offers to stay when the recorder cannot apply a withdrawal', async () => {
    const h = await connected(true, (call) =>
      call.decision === 'withdraw' ? refuse(409, 'recording_withdrawal_not_supported')() : answer(call)
    );
    await click(WITHDRAW);
    await waitFor(() => expect(shown(CANNOT_WITHDRAW)).toBe(true));
    expect([shown(FAILED), button(WITHDRAW)]).toEqual([false, false]);
    await settle();
    expect(shown(TURNED_OFF)).toBe(true);
    expect(devices()).toEqual(['false', 'false', 'false']);
    expect(text('prompt-reason')).toBe('none');
    expect(sent(h)).toEqual(['PA_1:stay:1', 'PA_1:withdraw:2']);
    // The button that was pressed has gone, and the focus goes on to the one that is left.
    expect(document.activeElement === screen.getByRole('button', { name: 'Stay in the recording' })).toBe(true);
    h.stop();
  });

  it('is done only when the answer says withdraw, sending again above a newer stored stay', async () => {
    const h = await connected(true, (call) =>
      call.decision === 'withdraw' && call.revision < 9
        ? { ...answer(call), decision: 'stay', revision: 8 }
        : answer(call)
    );
    await click(WITHDRAW);
    await waitFor(() => expect(text('prompt-reason')).toBe('live_start'));
    expect(sent(h)).toEqual(['PA_1:stay:1', 'PA_1:withdraw:2', 'PA_1:withdraw:9']);
    expect(devices()).toEqual(['true', 'true', 'true']);
    h.stop();
  });

  it('turns the devices off and shows the failure when no answer says withdraw', async () => {
    const h = await connected(true, (call) =>
      call.decision === 'withdraw' ? { ...answer(call), decision: 'stay' } : answer(call)
    );
    await click(WITHDRAW);
    await waitFor(() => expect(shown(TURNED_OFF)).toBe(true));
    expect(shown(FAILED)).toBe(true);
    expect(devices()).toEqual(['false', 'false', 'false']);
    expect(text('prompt-reason')).toBe('none');
    expect(sent(h)).toHaveLength(5);
    expect(button(WITHDRAW)).toBe(true);
    await act(async () => { h.getLastSession()!.emitPatch({ connectionId: 'PA_2', reconnectEpoch: 1 }); });
    await waitFor(() => expect(text('prompt-reason')).toBe('live_start'));
    expect(sent(h)).toHaveLength(5);
    h.stop();
  });

  it('offers to stay beside the withdrawal that failed, also with the keyboard', async () => {
    let store = () => {};
    const stored = new Promise<void>((resolve) => { store = resolve; });
    const h = await connected(true, async (call, n) => {
      if (n === 3) await stored;
      return call.decision === 'withdraw' ? refuse(409, 'conflict')() : answer(call);
    });
    await click(WITHDRAW);
    await waitFor(() => expect(shown(TURNED_OFF)).toBe(true));
    const stay = screen.getByRole('button', { name: 'Stay in the recording' });
    expect(stay.parentElement!.contains(screen.getByRole('button', { name: WITHDRAW }))).toBe(true);
    const user = userEvent.setup();
    screen.getByRole('button', { name: WITHDRAW }).focus();
    await user.tab({ shift: true });
    expect(document.activeElement === stay).toBe(true);
    await user.tab();
    await user.tab({ shift: true });
    await user.keyboard('{Enter}');
    await waitFor(() => expect(stay.getAttribute('aria-disabled')).toBe('true'));
    // A button that is disabled for real loses the focus in a browser.
    expect([stay.hasAttribute('disabled'), document.activeElement === stay]).toEqual([false, true]);
    await user.keyboard('{Enter}');
    store();
    await waitFor(() => expect(devices()).toEqual(['true', 'true', 'false']));
    expect(sent(h)).toEqual(['PA_1:stay:1', 'PA_1:withdraw:2', 'PA_1:stay:3']);
    expect(shown(FAILED)).toBe(false);
    expect(document.activeElement === screen.getByRole('button', { name: WITHDRAW })).toBe(true);
    h.stop();
  });

  it('leaves the focus where the person has moved it while the stay is stored', async () => {
    let store = () => {};
    const stored = new Promise<void>((resolve) => { store = resolve; });
    const h = await connected(true, async (call, n) => {
      if (n === 3) await stored;
      return call.decision === 'withdraw' ? refuse(409, 'conflict')() : answer(call);
    });
    await click(WITHDRAW);
    await waitFor(() => expect(shown(TURNED_OFF)).toBe(true));
    await click('Stay in the recording');
    const elsewhere = document.body.appendChild(document.createElement('input'));
    elsewhere.focus();
    store();
    await waitFor(() => expect(button('Stay in the recording')).toBe(false));
    expect(document.activeElement === elsewhere).toBe(true);
    elsewhere.remove();
    h.stop();
  });

  it('turns the devices off when the withdrawal is refused for another reason', async () => {
    const h = await connected(true, (call) =>
      call.decision === 'withdraw' ? refuse(409, 'conflict')() : answer(call)
    );
    await click(WITHDRAW);
    await waitFor(() => expect(shown(TURNED_OFF)).toBe(true));
    expect(devices()).toEqual(['false', 'false', 'false']);
    h.stop();
  });
});

describe('a stay that is not stored', () => {
  beforeEach(reset);
  afterEach(() => { cleanup(); reset(); });

  it('adds no line while consent is not enforced', async () => {
    const h = await connected(false, refuse(409, 'conflict'));
    expect(h.getConsentCalls()).toHaveLength(1);
    expect(shown(NOT_STORED)).toBe(false);
    h.stop();
  });

  it('says the person is not being recorded and offers to try again', async () => {
    const h = await connected(true, (call, n) => (n === 1 ? refuse(409, 'conflict')() : answer(call)));
    await waitFor(() => expect(shown(NOT_STORED)).toBe(true));
    await click('Try again');
    await waitFor(() => expect(shown(NOT_STORED)).toBe(false));
    expect(sent(h)).toEqual(['PA_1:stay:1', 'PA_1:stay:2']);
    h.stop();
  });

  it('says the same when the stay sent after a full reconnect is refused', async () => {
    const h = await connected(true, (call) =>
      call.connectionId === 'PA_2' ? refuse(409, 'conflict')() : answer(call)
    );
    expect(shown(NOT_STORED)).toBe(false);
    await act(async () => { h.getLastSession()!.emitPatch({ connectionId: 'PA_2', reconnectEpoch: 1 }); });
    await waitFor(() => expect(shown(NOT_STORED)).toBe(true));
    expect(text('prompt-reason')).toBe('none');
    h.stop();
  });
});
