import type { DevicesNotBack, MediaSession } from '../../../api/media/mediaSession';
import { settledWithin } from '../../../api/media/settledWithin';

/** Longest wait for the devices to be off. They send nothing meanwhile, and one that is turned on again waits by itself. */
const DEVICES_OFF_CAP_MS = 1000;

/**
 * Turns off the devices that read as on. The snapshot does not name a device that is still on its way: `every` turns off
 * all of them whatever it says. Those are waited for only with `isWaitingForAll`, because the browser can keep one open
 * for as long as it asks the person. None of them sends anything from the moment of the call.
 */
export async function disableLocalSessionTracks(session: MediaSession, { every = false, isWaitingForAll = false } = {}): Promise<void> {
  const local = session.getSnapshot().participants.find((p) => p.isLocal);
  const turnOff = async (isOn: boolean, call: () => Promise<void>): Promise<void> => {
    if (!isOn && !every) return;
    const done = call().catch(() => undefined);
    if (isOn || isWaitingForAll) await done;
  };
  const turningOff = [
    turnOff(Boolean(local?.micOn), () => session.setMicrophone(false)),
    turnOff(Boolean(local?.cameraOn), () => session.setCamera(false)),
    turnOff(Boolean(local?.screenSharing || local?.screenShareAudioOn), () => session.setScreenShare(false)),
  ];
  // In the same step as the calls: the client can take long for each, and can fail.
  session.stopTurnedOff?.();
  await settledWithin(Promise.all(turningOff), DEVICES_OFF_CAP_MS);
}

/** `onFailed` hears of the devices that are off because they could not be turned on, while the answer still counts. */
export async function restoreSessionTracks(
  session: MediaSession,
  restore: { micOn: boolean; cameraOn: boolean },
  isStillValid: () => boolean,
  onFailed?: (notBack: DevicesNotBack) => void
): Promise<boolean> {
  if (!isStillValid()) return false;
  const notBack: DevicesNotBack = { mic: false, camera: false, screenShare: false };
  const isOn = (device: 'micOn' | 'cameraOn') => Boolean(session.getSnapshot().participants.find((p) => p.isLocal)?.[device]);
  if (restore.micOn && !session.getSnapshot().mutedByHost) {
    await session.setMicrophone(true).catch(() => { notBack.mic = !isOn('micOn'); });
    if (!isStillValid()) return false;
  }
  if (restore.cameraOn) {
    await session.setCamera(true).catch(() => { notBack.camera = !isOn('cameraOn'); });
    if (!isStillValid()) return false;
  }
  if (notBack.mic || notBack.camera) onFailed?.(notBack);
  return true;
}
