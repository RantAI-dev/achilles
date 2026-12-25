/**
 * The devices that the media session itself is turning off. They count as off from the moment of the call: a slow
 * one would otherwise change in the snapshot later, which looks like a press of the person. One that could not be
 * turned off counts as on again, because its track still goes out.
 *
 * A press of the person is not followed here: the button shows the device as on until it is off.
 */
import type { MediaParticipantState } from './mediaSession';

type Device = 'microphone' | 'camera' | 'screenShare';

/** `onSettled` runs each time a device is off, or has failed to go off. */
export function createDevicesGoingOff(onSettled: () => void) {
  const calls: Record<Device, number> = { microphone: 0, camera: 0, screenShare: 0 };
  return {
    /** Settles when the call has, and never fails. */
    async follow(device: Device, turningOff: Promise<unknown>): Promise<void> {
      calls[device] += 1;
      await turningOff.catch(() => undefined);
      calls[device] -= 1;
      onSettled();
    },
    apply(local: MediaParticipantState): MediaParticipantState {
      const micOn = local.micOn && !calls.microphone;
      return {
        ...local,
        micOn,
        isSpeaking: micOn && local.isSpeaking,
        cameraOn: local.cameraOn && !calls.camera,
        screenSharing: local.screenSharing && !calls.screenShare,
        screenShareAudioOn: local.screenShareAudioOn && !calls.screenShare,
      };
    },
  };
}
