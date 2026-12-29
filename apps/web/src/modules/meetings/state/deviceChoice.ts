// What the microphone and camera switches show before a call. The one place that holds it: the bar shows it, and the
// join reads it each time it needs it, so a press counts until the call is open.
import { useSyncExternalStore } from 'react';
import type { DeviceChoice, LiveDeviceChoice, MediaSession } from '../../../api/media/mediaSession';

export interface JoinDeviceChoice extends LiveDeviceChoice {
  choose(next: Partial<DeviceChoice>): void;
  /**
   * The call is open. Answers with the session for the page's buttons. A press that the page still takes for one before
   * the call goes to this session too.
   */
  open(session: MediaSession): MediaSession;
  close(): void;
  /** `devices` without those that the person has turned off in the open call. */
  withoutTurnedOff(devices: DeviceChoice): DeviceChoice;
}

export function createDeviceChoice(): JoinDeviceChoice {
  let now: DeviceChoice = { micOn: true, cameraOn: true };
  let turnedOff: DeviceChoice = { micOn: false, cameraOn: false };
  let call: MediaSession | null = null;
  const listeners = new Set<() => void>();
  return {
    get micOn() { return now.micOn; },
    get cameraOn() { return now.cameraOn; },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    choose(next) {
      const before = now;
      now = { micOn: next.micOn ?? before.micOn, cameraOn: next.cameraOn ?? before.cameraOn };
      if (now.micOn !== before.micOn) void call?.setMicrophone(now.micOn).catch(() => undefined);
      if (now.cameraOn !== before.cameraOn) void call?.setCamera(now.cameraOn).catch(() => undefined);
      for (const listener of [...listeners]) listener();
    },
    open(session) {
      turnedOff = { micOn: false, cameraOn: false };
      const note = (device: keyof DeviceChoice, turn: (on: boolean) => Promise<void>) => (on: boolean) => {
        turnedOff = { ...turnedOff, [device]: !on };
        return turn(on);
      };
      call = {
        ...session,
        setMicrophone: note('micOn', session.setMicrophone),
        setCamera: note('cameraOn', session.setCamera),
      };
      return call;
    },
    close() { call = null; },
    withoutTurnedOff: ({ micOn, cameraOn }) => ({
      micOn: micOn && !turnedOff.micOn,
      cameraOn: cameraOn && !turnedOff.cameraOn,
    }),
  };
}

const neverChanges = () => () => undefined;

/** Both switches as they are now, on without a `choice`. */
export function useDeviceChoice(choice: LiveDeviceChoice | undefined): DeviceChoice {
  const subscribe = choice?.subscribe ?? neverChanges;
  return {
    micOn: useSyncExternalStore(subscribe, () => choice?.micOn ?? true),
    cameraOn: useSyncExternalStore(subscribe, () => choice?.cameraOn ?? true),
  };
}
