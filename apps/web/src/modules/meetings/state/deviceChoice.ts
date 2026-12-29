// What the microphone and camera switches show before a call. The one place that holds it: the bar shows it, and the
// join reads it each time it needs it, so a press counts until the call is open.
import { useSyncExternalStore } from 'react';
import type { DeviceChoice, LiveDeviceChoice, MediaSession } from '../../../api/media/mediaSession';
import type { RecordingConsentPrompt, SessionConsentState } from './recordingConsentFlow';

/** The notice about a recording that opened with the call. Until its answer Stay turns on what the switches show. */
interface JoinNotice {
  isOpen(): boolean;
  /** What Stay turns on from now. */
  follow(choice: DeviceChoice): void;
}

export interface JoinDeviceChoice extends LiveDeviceChoice {
  /** What the switches show now, as a copy that does not change. */
  copy(): DeviceChoice;
  choose(next: Partial<DeviceChoice>): void;
  /** The choice for one join. Both read as off once the page has left that join, so it opens nothing more. */
  whileCurrent(isCurrent: () => boolean): LiveDeviceChoice;
  /**
   * The call is open. Answers with the session for the page's buttons. A press that the page still takes for one before
   * the call goes to this session too, and a device that is on although its switch shows off goes off. While `notice` is
   * open no device goes on: the press is kept for its Stay.
   */
  open(session: MediaSession, notice: JoinNotice): MediaSession;
  /** The page has left the join or the call. */
  close(): void;
  /** What the page knows about a recording has changed: a join under way asks again whether it may have the devices. */
  recheck(): void;
  /** Both switches start as on again for another signed-in person. */
  startFor(sessionEpoch: number): void;
  /** `devices` without those that the person has turned off in the open call. */
  withoutTurnedOff(devices: DeviceChoice): DeviceChoice;
}

const BOTH_ON: DeviceChoice = { micOn: true, cameraOn: true };
const NONE: DeviceChoice = { micOn: false, cameraOn: false };

export function createDeviceChoice(): JoinDeviceChoice {
  let now = BOTH_ON;
  let turnedOff = NONE;
  let call: MediaSession | null = null;
  let epoch: number | null = null;
  const listeners = new Set<() => void>();
  const tell = (): void => { for (const listener of [...listeners]) listener(); };
  const change = (next: DeviceChoice): void => {
    now = next;
    tell();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    get micOn() { return now.micOn; },
    get cameraOn() { return now.cameraOn; },
    subscribe,
    copy: () => now,
    choose(next) {
      const before = now;
      change({ micOn: next.micOn ?? before.micOn, cameraOn: next.cameraOn ?? before.cameraOn });
      if (now.micOn !== before.micOn) void call?.setMicrophone(now.micOn).catch(() => undefined);
      if (now.cameraOn !== before.cameraOn) void call?.setCamera(now.cameraOn).catch(() => undefined);
    },
    whileCurrent: (isCurrent) => ({
      get micOn() { return isCurrent() && now.micOn; },
      get cameraOn() { return isCurrent() && now.cameraOn; },
      subscribe,
    }),
    open(session, notice) {
      turnedOff = NONE;
      const press = (device: keyof DeviceChoice, turn: (on: boolean) => Promise<void>) => async (on: boolean) => {
        turnedOff = { ...turnedOff, [device]: !on };
        if (call === opened && notice.isOpen()) {
          if (now[device] !== on) change({ ...now, [device]: on });
          notice.follow(now);
          if (on) return;
        }
        await turn(on);
      };
      const opened: MediaSession = {
        ...session,
        setMicrophone: press('micOn', session.setMicrophone),
        setCamera: press('cameraOn', session.setCamera),
      };
      call = opened;
      if (notice.isOpen()) notice.follow(now);
      const local = session.getSnapshot().participants.find((p) => p.isLocal);
      if (local?.micOn && !now.micOn) void opened.setMicrophone(false).catch(() => undefined);
      if (local?.cameraOn && !now.cameraOn) void opened.setCamera(false).catch(() => undefined);
      return opened;
    },
    close() {
      call = null;
      tell();
    },
    recheck: tell,
    startFor(next) {
      if (epoch !== null && epoch !== next) change(BOTH_ON);
      epoch = next;
    },
    withoutTurnedOff: ({ micOn, cameraOn }) => ({
      micOn: micOn && !turnedOff.micOn,
      cameraOn: cameraOn && !turnedOff.cameraOn,
    }),
  };
}

export function joinNoticeOf(consent: SessionConsentState, setPrompt: (next: RecordingConsentPrompt) => void): JoinNotice {
  return {
    isOpen: () => consent.prompt?.reason === 'connect_race',
    follow({ micOn, cameraOn }) {
      const { prompt } = consent;
      if (!prompt) return;
      // A cut, or the end of the recording, gives back what these two hold.
      if (consent.pendingConnectRestore) consent.pendingConnectRestore = { micOn, cameraOn };
      if (consent.preReconnectMedia) consent.preReconnectMedia = { ...consent.preReconnectMedia, micOn, cameraOn };
      if (prompt.willEnableMic === micOn && prompt.willEnableCamera === cameraOn) return;
      setPrompt({ ...prompt, willEnableMic: micOn, willEnableCamera: cameraOn });
    },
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
