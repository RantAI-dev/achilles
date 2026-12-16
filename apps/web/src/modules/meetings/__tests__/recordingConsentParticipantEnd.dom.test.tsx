import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetRecordingConsent } from '../state/recordingState';
import { T1, T2, USER_ID, createHarness, makeMeeting, wsRec } from './recordingConsentHarness';

// A participant who is not the host, whose live_start prompt opened from LiveKit's isRecording before any
// server frame named the recording. These tests send the server frames in the order staging sends them
// (starting, recording, stopping, processing, ready) and check the prompt after each step.

const T_RECORDING = '2026-12-14T10:01:10.000Z';
const T_STOPPING = '2026-12-14T10:02:00.000Z';
const T_PROCESSING = '2026-12-14T10:02:01.000Z';
const T_READY = '2026-12-14T10:02:30.000Z';
const T_NEXT = '2026-12-14T10:05:00.000Z';

type Guest = ReturnType<typeof createHarness>;

async function joinAsParticipant(): Promise<Guest> {
  const user = userEvent.setup();
  const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
  await guest.openSocket();
  await user.click(screen.getByRole('button', { name: 'Join' }));
  await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
  return guest;
}

async function letLiveKitRise(guest: Guest): Promise<void> {
  await act(async () => {
    guest.getLastSession()!.emitPatch({ isRecording: true });
  });
  await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));
}

describe('participant live_start prompt when the recording ends', () => {
  beforeEach(() => {
    resetRecordingConsent();
  });

  afterEach(() => {
    cleanup();
    resetRecordingConsent();
  });

  it('a prompt opened from LiveKit with no id closes on the server terminal frame while LiveKit still reports isRecording', async () => {
    const guest = await joinAsParticipant();
    await letLiveKitRise(guest);
    expect(screen.getByTestId('prompt-id').textContent).toBe('null');

    // Only the terminal frame reaches this participant before LiveKit drops, so nothing ever names the id.
    await guest.receiveWs(wsRec('ev-term-only-end', 'rec-term-only', 'processing', T_PROCESSING, {
      endedAt: T_PROCESSING,
      endReason: 'host_stopped',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(guest.getLastSession()!.getSnapshot().isRecording).toBe(true);
    guest.stop();
  });

  it('staging frame order: the prompt closes on processing and stays closed through ready while LiveKit still reports isRecording', async () => {
    const guest = await joinAsParticipant();
    await letLiveKitRise(guest);

    await guest.receiveWs(wsRec('ev-order-start', 'rec-order-1', 'starting', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-order-1'));
    await guest.receiveWs(wsRec('ev-order-recording', 'rec-order-1', 'recording', T_RECORDING));
    await guest.receiveWs(wsRec('ev-order-stopping', 'rec-order-1', 'stopping', T_STOPPING));
    await guest.receiveWs(wsRec('ev-order-processing', 'rec-order-1', 'processing', T_PROCESSING, {
      endedAt: T_PROCESSING,
      endReason: 'host_stopped',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));

    // The ready frame runs the evaluation again. LiveKit still reports the recording, and it ended,
    // so the prompt must not reopen with the id the server never named.
    await guest.receiveWs(wsRec('ev-order-ready', 'rec-order-1', 'ready', T_READY, {
      endedAt: T_PROCESSING,
      endReason: 'host_stopped',
    }));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    expect(guest.getLastSession()!.getSnapshot().isRecording).toBe(true);
    guest.stop();
  });

  it('a late terminal frame for an earlier recording does not close the prompt for the recording that is live', async () => {
    const guest = await joinAsParticipant();
    await letLiveKitRise(guest);

    await guest.receiveWs(wsRec('ev-live-start', 'rec-live-2', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-live-2'));

    await guest.receiveWs(wsRec('ev-old-end', 'rec-old-1', 'processing', T1, {
      endedAt: T1,
      endReason: 'host_stopped',
    }));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start');
    expect(screen.getByTestId('prompt-id').textContent).toBe('rec-live-2');
    guest.stop();
  });

  it('after the server reported the previous recording ended, the next live recording opens its own live_start prompt', async () => {
    const guest = await joinAsParticipant();
    await letLiveKitRise(guest);

    await guest.receiveWs(wsRec('ev-next-start-1', 'rec-next-1', 'starting', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-next-1'));
    await guest.receiveWs(wsRec('ev-next-processing-1', 'rec-next-1', 'processing', T_PROCESSING, {
      endedAt: T_PROCESSING,
      endReason: 'host_stopped',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));

    await guest.receiveWs(wsRec('ev-next-start-2', 'rec-next-2', 'starting', T_NEXT, { startedAt: T_NEXT }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));
    expect(screen.getByTestId('prompt-id').textContent).toBe('rec-next-2');
    guest.stop();
  });
});
