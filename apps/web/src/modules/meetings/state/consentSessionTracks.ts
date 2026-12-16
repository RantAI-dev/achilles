import type { MediaSession } from '../../../api/media/mediaSession';

export async function disableLocalSessionTracks(
  session: MediaSession,
  flags?: { mic?: boolean; camera?: boolean; screenShare?: boolean }
): Promise<void> {
  const local = flags ? null : session.getSnapshot().participants.find((p) => p.isLocal);
  const mic = flags ? Boolean(flags.mic) : Boolean(local?.micOn);
  const cam = flags ? Boolean(flags.camera) : Boolean(local?.cameraOn);
  const screen = flags
    ? Boolean(flags.screenShare)
    : Boolean(local?.screenSharing || local?.screenShareAudioOn);
  await Promise.all([
    mic ? session.setMicrophone(false).catch(() => undefined) : Promise.resolve(),
    cam ? session.setCamera(false).catch(() => undefined) : Promise.resolve(),
    screen ? session.setScreenShare(false).catch(() => undefined) : Promise.resolve(),
  ]);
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
