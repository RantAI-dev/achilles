// The notice for a recording that starts, or is replaced by another one, while the person is in the meeting.
import type { MediaSession } from '../../../api/media/mediaSession';
import { resolveReconnectMediaBase, type RecordingConsentPrompt, type SessionConsentState } from './recordingConsentFlow';
import { turnDevicesOff } from './recordingNoticeDevices';
import { bringDevicesBack, endFailedCheck, followedWithdrawal, keepWanted, leaveDevicesOff, turnOffForWithdrawal } from './recordingRoomAnswer';
import { notifyRoomCheck } from './recordingRoomCheck';
import { holdSendingAgain } from './recordingSendingWait';

/**
 * Moves the page to `next`. The devices go off as a notice opens that keeps them off. They come back when it closes
 * by itself, and when the page learns that the recorder leaves the person out.
 */
export function followLiveNotice(params: {
  session: MediaSession | null;
  consent: SessionConsentState;
  next: RecordingConsentPrompt | null;
  isSessionActive: () => boolean;
  setPrompt: (next: RecordingConsentPrompt | null) => void;
}): void {
  const { session, consent, next, isSessionActive, setPrompt } = params;
  const before = consent.prompt;
  // This runs with every fetched meeting and every event about a recording, and each can tell the page again what is recorded.
  if (endFailedCheck(consent.roomCheck)) notifyRoomCheck(consent.roomCheck);
  if (session) {
    // The server named a recording again after the page saw its end. A withdrawal from it has no answer, so the
    // devices go off as after a try that failed, until that answer or a Stay.
    for (const recordingId of consent.roomCheck.answers?.namedAgain() ?? []) {
      holdSendingAgain(session, consent, recordingId);
      void turnOffForWithdrawal(session, consent, recordingId);
    }
  }
  const followed = followedWithdrawal(consent);
  // No press by the person is needed for the devices that a withdrawal keeps off, once that recording is over, after a
  // cut or after the page said that they wait for the end.
  const isDue = Boolean(followed?.isOver && followed.isDueAtEnd);
  if (followed?.isOver) {
    // A notice that keeps the devices off until Stay names what Stay turns on, so it goes by what was on.
    const namesDevices = next !== null && !next.leftOutUntilStay;
    if (!followed.areOff || namesDevices) consent.withdrawal = null;
    // Any other notice names no device, so its Stay turns none on.
    else if (next !== null || !isDue) leaveDevicesOff(consent);
  }
  if (next === before) {
    if (session && next === null && isDue && !consent.roomCheck.isHolding) void bringDevicesBack(session, consent, isSessionActive);
    return;
  }
  if (!session || next?.reason !== 'live_start') {
    setPrompt(next);
    if (!session || next !== null) return;
    keepWanted(consent, session);
    if (!consent.roomCheck.isHolding) void bringDevicesBack(session, consent, isSessionActive);
    return;
  }
  if (next.leftOutUntilStay) {
    setPrompt(next);
    if (!before || before.leftOutUntilStay) return;
    keepWanted(consent, session);
    if (!consent.roomCheck.isHolding) void bringDevicesBack(session, consent, isSessionActive);
    return;
  }
  const { participants, mutedByHost } = session.getSnapshot();
  const base = resolveReconnectMediaBase(
    consent.preReconnectMedia, consent.pendingConnectRestore, participants.find((p) => p.isLocal)
  );
  consent.preReconnectMedia = base;
  turnDevicesOff(session, consent, true);
  setPrompt({
    ...next,
    willEnableMic: base.micOn && !mutedByHost,
    willEnableCamera: base.cameraOn,
    screenShareStopped: next.screenShareStopped || base.screenSharing,
  });
}
