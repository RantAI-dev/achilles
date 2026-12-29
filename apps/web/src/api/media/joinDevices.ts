/**
 * Microphone and camera of a LiveKit session while its call opens (openDevices.ts). Nothing of a device goes out from the
 * step on in which it is turned off, however long the client takes for it: its sender is emptied at once.
 *
 * A recording that may not have the devices turns off at once what is already on. In the open call the page decides that.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */
import type { createDevicesGoingOff } from './devicesGoingOff';
import type { DeviceChoice, LiveDeviceChoice } from './mediaSession';
import { openDevices } from './openDevices';

type Turn = (on: boolean) => Promise<unknown>;
type Device = 'microphone' | 'camera';
interface Participant {
  isMicrophoneEnabled: boolean;
  isCameraEnabled: boolean;
  setCameraEnabled: Turn;
}

export function createJoinDevices({ goingOff, emptyTurnedOff, mayOpen, participant, turnMicrophone }: {
  goingOff: ReturnType<typeof createDevicesGoingOff>;
  emptyTurnedOff: () => void;
  mayOpen: () => boolean;
  participant: Participant;
  turnMicrophone: Turn;
}) {
  let check: (() => void) | null = null;
  const lastTurnedOff = new Set<Device>();
  const following = (device: Device, turn: Turn): Turn => (on) => {
    const turning = turn(on);
    lastTurnedOff.delete(device);
    if (on) return turning;
    lastTurnedOff.add(device);
    emptyTurnedOff();
    return goingOff.follow(device, turning);
  };
  return {
    open: (choice: DeviceChoice & Partial<LiveDeviceChoice>): Promise<void> =>
      openDevices(
        choice, mayOpen,
        { micOn: following('microphone', turnMicrophone), cameraOn: following('camera', (on) => participant.setCameraEnabled(on)) },
        (next) => { check = next; }
      ),
    /** Turned off while the call opened, and that has worked. */
    isOff: (device: Device): boolean =>
      lastTurnedOff.has(device) && !(device === 'microphone' ? participant.isMicrophoneEnabled : participant.isCameraEnabled),
    /** The room records now, or no longer. */
    recordingChanged: (): void => check?.(),
  };
}
