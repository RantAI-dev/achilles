// The notice for a recording that starts, or is replaced by another one, while the person is in the meeting.
import type { MediaSession } from '../../../api/media/mediaSession';
import { disableLocalSessionTracks } from './consentSessionTracks';
import { resolveReconnectMediaBase, type RecordingConsentPrompt, type SessionConsentState } from './recordingConsentFlow';
import { bringDevicesBack } from './recordingRoomAnswer';

/** Moves the page to `next`: the devices go off as the notice opens, and come back when it closes by itself. */
export function followLiveNotice(params: {
  session: MediaSession | null;
  consent: SessionConsentState;
  next: RecordingConsentPrompt | null;
  isSessionActive: () => boolean;
  setPrompt: (next: RecordingConsentPrompt | null) => void;
}): void {
  const { session, consent, next, isSessionActive, setPrompt } = params;
  const before = consent.prompt;
  if (next === before) return;
  if (!session || next?.reason !== 'live_start') {
    setPrompt(next);
    if (session && next === null && before?.reason === 'live_start' && !consent.roomCheck.isHolding) {
      void bringDevicesBack(session, consent, isSessionActive);
    }
    return;
  }
  const { participants, mutedByHost } = session.getSnapshot();
  const base = resolveReconnectMediaBase(
    consent.preReconnectMedia, consent.pendingConnectRestore, participants.find((p) => p.isLocal)
  );
  consent.preReconnectMedia = base;
  void disableLocalSessionTracks(session);
  setPrompt({
    ...next,
    willEnableMic: base.micOn && !mutedByHost,
    willEnableCamera: base.cameraOn,
    screenShareStopped: next.screenShareStopped || base.screenSharing,
  });
}
