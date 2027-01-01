/**
 * The devices that the media session itself is turning off. They count as off from the moment of the call: a slow
 * one would otherwise change in the snapshot later, which looks like a press of the person. One that could not be
 * turned off counts as on again only while its track still goes out.
 *
 * A press of the person is not followed here: the button shows the device as on until it is off.
 */
import type { MediaParticipantState } from './mediaSession';

type Device = 'microphone' | 'camera' | 'screenShare';

/**
 * `onSettled` runs each time a device is off, or has failed to go off. `isStopped` tells by the client's name of a
 * source that its device counts as off although the client can still have it on (senderGate.ts).
 */
export function createDevicesGoingOff(onSettled: () => void, isStopped: (source: string) => boolean = () => false) {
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
      const micOn = local.micOn && !calls.microphone && !isStopped('microphone');
      const isShareGoing = calls.screenShare > 0 || isStopped('screen_share');
      return {
        ...local,
        micOn,
        isSpeaking: micOn && local.isSpeaking,
        cameraOn: local.cameraOn && !calls.camera && !isStopped('camera'),
        screenSharing: local.screenSharing && !isShareGoing,
        screenShareAudioOn: local.screenShareAudioOn && !isShareGoing,
      };
    },
  };
}
