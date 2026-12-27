/**
 * Turns off a device whose track the browser did not put back on its sender: the button would say that it is on, and
 * nobody would hear or see the person. Microphone and camera are unpublished and not muted, so that the next press
 * captures them anew on a sender of their own.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */
import type { DevicesNotBack } from './mediaSession';

interface SilentTrack {
  source?: string;
  isMuted?: boolean;
}

interface Participant {
  unpublishTrack?(track: SilentTrack, stop: boolean): Promise<unknown>;
  setScreenShareEnabled?(on: boolean): Promise<unknown>;
}

const DEVICES: Record<string, keyof DevicesNotBack> = {
  microphone: 'mic', camera: 'camera', screen_share: 'screenShare', screen_share_audio: 'screenShare',
};

/** Answers with the devices that were on until now, or with nothing. */
export async function turnOffSilent(participant: Participant, tracks: SilentTrack[]): Promise<DevicesNotBack | undefined> {
  const notBack: DevicesNotBack = { mic: false, camera: false, screenShare: false };
  await Promise.all(tracks.map(async (track) => {
    const device = DEVICES[track.source ?? ''];
    if (!device) return;
    if (!track.isMuted) notBack[device] = true;
    await (device === 'screenShare' ? participant.setScreenShareEnabled?.(false) : participant.unpublishTrack?.(track, true));
  }).map((turningOff) => turningOff.catch(() => undefined)));
  return Object.values(notBack).includes(true) ? notBack : undefined;
}
