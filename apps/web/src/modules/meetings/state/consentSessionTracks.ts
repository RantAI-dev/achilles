import type { MediaSession } from '../../../api/media/mediaSession';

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
  await Promise.all(turningOff);
}

export async function restoreSessionTracks(
  session: MediaSession,
  restore: { micOn: boolean; cameraOn: boolean },
  isStillValid: () => boolean
): Promise<boolean> {
  if (!isStillValid()) return false;
  if (restore.micOn && !session.getSnapshot().mutedByHost) {
    await session.setMicrophone(true).catch(() => undefined);
    if (!isStillValid()) return false;
  }
  if (restore.cameraOn) {
    await session.setCamera(true).catch(() => undefined);
    if (!isStillValid()) return false;
  }
  return true;
}
