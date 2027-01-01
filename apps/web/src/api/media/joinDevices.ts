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
import { openDevices, type FollowJoin } from './openDevices';

type Turn = (on: boolean) => Promise<unknown>;
type Device = 'microphone' | 'camera';
type OnMute = (trackSid: string, isMuted: boolean) => void;

/** The parts of the client's room this needs. `engine` is not in the client's public types. */
interface JoiningRoom {
  localParticipant: {
    isMicrophoneEnabled: boolean;
    isCameraEnabled: boolean;
    setCameraEnabled: Turn;
    trackPublications?: { get(trackSid: string): { source: string } | undefined };
  };
  engine?: { on?(event: 'remoteMute', listener: OnMute): unknown; off?(event: 'remoteMute', listener: OnMute): unknown };
}

export function createJoinDevices(room: object, { goingOff, emptyTurnedOff, stopTurnedOff, mayOpen, turnMicrophone, onMicrophoneMuted }: {
  goingOff: ReturnType<typeof createDevicesGoingOff>;
  emptyTurnedOff: () => void;
  stopTurnedOff: () => void;
  mayOpen: () => boolean;
  turnMicrophone: Turn;
  /** The host muted a microphone whose switch shows on. */
  onMicrophoneMuted: () => void;
}) {
  const { localParticipant: participant } = room as JoiningRoom;
  let check: (() => void) | null = null;
  const lastTurnedOff = new Set<Device>();
  const following = (device: Device, turn: Turn): Turn => (on) => {
    const turning = turn(on);
    lastTurnedOff.delete(device);
    if (on) return turning;
    lastTurnedOff.add(device);
    // Only the person's own press can fail and leave the device on.
    (mayOpen() ? emptyTurnedOff : stopTurnedOff)();
    return goingOff.follow(device, turning);
  };
  const follow = (choice: DeviceChoice & Partial<LiveDeviceChoice>): FollowJoin => (listener) => {
    // The server's own word. The room reports no mute of a track that this session is muting already.
    const hearMute: OnMute = (trackSid, isMuted) => {
      const source = isMuted && participant.trackPublications?.get(trackSid)?.source;
      if (source === 'microphone' && choice.micOn) onMicrophoneMuted();
      if (source === 'microphone' || source === 'camera') listener(source === 'camera' ? 'cameraOn' : 'micOn');
    };
    // Read here, after the connection: the client can make a new engine while it connects.
    const { engine } = room as JoiningRoom;
    check = () => listener();
    const stopFollowing = choice.subscribe?.(check);
    engine?.on?.('remoteMute', hearMute);
    return () => {
      check = null;
      stopFollowing?.();
      engine?.off?.('remoteMute', hearMute);
    };
  };
  return {
    open: (choice: DeviceChoice & Partial<LiveDeviceChoice>): Promise<void> =>
      openDevices(choice, follow(choice), mayOpen, {
        micOn: following('microphone', turnMicrophone),
        cameraOn: following('camera', (on) => participant.setCameraEnabled(on)),
      }),
    /** Turned off while the call opened, and that has worked. */
    isOff: (device: Device): boolean =>
      lastTurnedOff.has(device) && !(device === 'microphone' ? participant.isMicrophoneEnabled : participant.isCameraEnabled),
    /** The room records now, or no longer. */
    recordingChanged: (): void => check?.(),
  };
}
