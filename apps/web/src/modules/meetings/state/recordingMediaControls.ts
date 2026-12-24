import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { resolveReconnectMediaBase, type SessionConsentState } from './recordingConsentFlow';
import { clearShareStopped, holdsDevices, notifyRoomCheck } from './recordingRoomCheck';

/** The media session the page's buttons use: it remembers what the person wants on, for after a cut or a notice. */
export function wrapSessionMediaControls(
  rawSession: MediaSession,
  consent: SessionConsentState,
  isSessionActive: () => boolean
): MediaSession {
  const recordIntent = (track: 'mic' | 'camera' | 'screenShare', on: boolean): void => {
    if (!isSessionActive()) return;
    const snap = rawSession.getSnapshot();
    if (snap.connection !== 'connected' && snap.connection !== 'reconnecting') return;
    const local = snap.participants.find((p) => p.isLocal);
    const base = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, local);
    consent.preReconnectMedia = {
      ...base,
      ...(track === 'mic' ? { micOn: on } : track === 'camera' ? { cameraOn: on } : { screenSharing: on }),
    };
  };
  const toggle = (
    track: 'mic' | 'camera' | 'screenShare',
    invoke: (on: boolean) => Promise<void>,
    isOn: (p: MediaSessionSnapshot['participants'][0]) => boolean
  ) => async (on: boolean): Promise<void> => {
    if (!on) recordIntent(track, false);
    const check = consent.roomCheck;
    if (on && isSessionActive() && holdsDevices(check, Boolean(rawSession.getSnapshot().isRecording))) {
      // It comes on with the answer. A share needs a new click, because the browser asks for one.
      if (track !== 'screenShare') recordIntent(track, true);
      check.refusedDevice = true;
      notifyRoomCheck(check);
      return;
    }
    await invoke(on);
    if (on && isSessionActive() && consent.prompt?.reason !== 'reconnect' && consent.prompt?.reason !== 'connect_race') {
      const local = rawSession.getSnapshot().participants.find((p) => p.isLocal);
      if (!local || !isOn(local)) return;
      recordIntent(track, true);
      if (track === 'screenShare') clearShareStopped(check);
    }
  };
  return {
    getSnapshot: () => rawSession.getSnapshot(),
    subscribe: (listener) => rawSession.subscribe(listener),
    setMicrophone: toggle('mic', (on) => rawSession.setMicrophone(on), (p) => p.micOn),
    setCamera: toggle('camera', (on) => rawSession.setCamera(on), (p) => p.cameraOn),
    setScreenShare: toggle('screenShare', (on) => rawSession.setScreenShare(on), (p) => Boolean(p.screenSharing || p.screenShareAudioOn)),
    setHandRaised: (raised) => rawSession.setHandRaised(raised),
    sendReaction: (reaction) => rawSession.sendReaction(reaction),
    attach: (identity, source, element) => rawSession.attach(identity, source, element),
    ...(rawSession.listDevices ? { listDevices: (kind) => rawSession.listDevices!(kind) } : {}),
    ...(rawSession.getActiveDevice ? { getActiveDevice: (kind) => rawSession.getActiveDevice!(kind) } : {}),
    ...(rawSession.switchDevice ? { switchDevice: (kind, id) => rawSession.switchDevice!(kind, id) } : {}),
    leave: () => rawSession.leave(),
  };
}
