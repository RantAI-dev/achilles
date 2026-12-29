// The devices of a call go on by what the switches show at that moment, not as they were when the connection began.
// The room and its participant are the real client's; `publish` and the capture of a device are stand-ins.
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { DeviceChoice, MediaConnectOptions } from '../mediaSession';
import { applyInitialConnectRecordingGate, createSessionConsentState } from '../../../modules/meetings/state/recordingConsentFlow';
import { resetRecordingConsent } from '../../../modules/meetings/state/recordingState';
import type { MeetingDetail } from '../../clients/meetings';
import { installFakeMediaClasses, joinedRoom, type standInForServer } from './publishingClient';

const realClient = { ...(await import('livekit-client')) };
realClient.setLogLevel('silent');

type Device = 'microphone' | 'camera';
let client: ReturnType<typeof standInForServer>;
let room: InstanceType<typeof realClient.Room>;
/** Every device that the browser was asked for, in order. */
let asked: Device[] = [];
let refused = new Set<Device>();
/** What the connection waits for, and what the browser waits for before it gives a device. */
let connecting: Promise<void> | undefined;
let answering: Partial<Record<Device, Promise<void>>> = {};
/** What the client waits for before it turns the microphone off. A rejection fails that call and leaves the device on. */
let turningOff: Promise<void>[] = [];

const JoinedRoom = joinedRoom(realClient, (joined, standIns) => {
  room = joined;
  client = standIns;
  Object.assign(joined, { connect: () => connecting });
  const { participant } = standIns;
  const createTracks = participant.createTracks as (options: { video?: unknown }) => Promise<unknown>;
  const setMicrophone = participant.setMicrophoneEnabled.bind(participant);
  participant.setMicrophoneEnabled = async (on) => {
    if (!on) await turningOff.shift();
    return setMicrophone(on);
  };
  participant.createTracks = async (options: { video?: unknown }) => {
    const device = options.video ? 'camera' : 'microphone';
    asked.push(device);
    await answering[device];
    if (refused.has(device)) throw new Error('NotAllowedError');
    return createTracks(options);
  };
});
mock.module('livekit-client', () => ({ ...realClient, Room: JoinedRoom }));
let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => {
  removeFakes();
  mock.module('livekit-client', () => realClient);
});
beforeEach(() => {
  asked = [];
  connecting = undefined;
  answering = {};
  turningOff = [];
  refused = new Set();
  resetRecordingConsent();
});

const { createLiveKitAdapter } = await import('../livekitSession');

function hold() {
  let release = (): void => undefined;
  let fail = (): void => undefined;
  const until = new Promise<void>((resolve, reject) => { release = resolve; fail = () => reject(new Error('failed')); });
  return { until, release, fail };
}

function switches(start: DeviceChoice) {
  let now = start;
  const listeners = new Set<() => void>();
  return {
    get micOn() { return now.micOn; },
    get cameraOn() { return now.cameraOn; },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    press(next: Partial<DeviceChoice>) {
      now = { ...now, ...next };
      for (const listener of [...listeners]) listener();
    },
    listeners,
  };
}

/** Starts to connect and hands the session over later, so that a test can press a switch meanwhile. */
function join(start: DeviceChoice, options: Partial<MediaConnectOptions> = {}) {
  const choice = switches(start);
  const session = createLiveKitAdapter().connect({
    serverUrl: 'wss://media.test', token: 'token', identity: 'alex-morgan', userId: 'user-1', meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
    micOn: start.micOn, cameraOn: start.cameraOn, deviceChoice: choice, ...options,
  });
  return { choice, session };
}

const settle = () => Bun.sleep(100);
const live = () =>
  client.captured.filter((track) => track.mediaStreamTrack.readyState === 'live' && !track.isMuted).map((track) => track.source);
const shown = async (session: ReturnType<typeof join>['session']) => {
  const local = (await session).getSnapshot().participants.find((p) => p.isLocal)!;
  return { micOn: local.micOn, cameraOn: local.cameraOn };
};

const BOTH = { micOn: true, cameraOn: true };
const NONE = { micOn: false, cameraOn: false };

describe('a switch pressed after the connection began and before the devices go on', () => {
  const CASES = [
    { name: 'both', off: NONE, left: [] },
    { name: 'the microphone', off: { micOn: false }, left: ['camera'] },
    { name: 'the camera', off: { cameraOn: false }, left: ['microphone'] },
  ];
  for (const { name, off, left } of CASES) {
    it(`does not open ${name} when switched off`, async () => {
      const connection = hold();
      connecting = connection.until;
      const { choice, session } = join(BOTH);
      await settle();
      choice.press(off);
      connection.release();
      expect(await shown(session)).toEqual({ ...BOTH, ...off });
      expect(asked as string[]).toEqual(left);
      expect(client.announced).toEqual(left);
      await (await session).leave();
    });
  }

  it('opens both when switched on', async () => {
    const connection = hold();
    connecting = connection.until;
    const { choice, session } = join(NONE);
    await settle();
    choice.press(BOTH);
    connection.release();
    expect(await shown(session)).toEqual(BOTH);
    expect(client.announced).toEqual(['microphone', 'camera']);
    await (await session).leave();
  });
});

describe('a switch pressed while the browser is still asking', () => {
  it('turns the microphone off at once, while the camera is not there yet', async () => {
    const camera = hold();
    answering.camera = camera.until;
    const { choice, session } = join(BOTH);
    await settle();
    expect(live()).toEqual(['microphone']);
    choice.press({ micOn: false });
    await settle();
    expect(live()).toEqual([]);
    camera.release();
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    expect((await session).getSnapshot().mutedByHost).toBe(false);
    await (await session).leave();
  });

  it('never asks for the camera when it is switched off during the question about the microphone', async () => {
    const microphone = hold();
    answering.microphone = microphone.until;
    const { choice, session } = join(BOTH);
    await settle();
    choice.press({ cameraOn: false });
    microphone.release();
    expect(await shown(session)).toEqual({ micOn: true, cameraOn: false });
    expect(asked).toEqual(['microphone']);
    await (await session).leave();
  });

  it('announces nothing of a device that is switched off during its own question', async () => {
    const microphone = hold();
    answering.microphone = microphone.until;
    const { choice, session } = join({ micOn: true, cameraOn: false });
    await settle();
    choice.press({ micOn: false });
    microphone.release();
    expect(await shown(session)).toEqual(NONE);
    await settle();
    expect(client.announced).toEqual([]);
    expect(live()).toEqual([]);
    await (await session).leave();
  });

  it('opens the microphone that is switched on while the camera is not there yet, and still reads a host mute', async () => {
    const camera = hold();
    answering.camera = camera.until;
    const { choice, session } = join({ micOn: false, cameraOn: true });
    await settle();
    choice.press({ micOn: true });
    camera.release();
    expect(await shown(session)).toEqual(BOTH);
    const own = room.localParticipant;
    room.emit(realClient.RoomEvent.TrackMuted, own.getTrackPublication(realClient.Track.Source.Microphone)!, own);
    expect((await session).getSnapshot().mutedByHost).toBe(true);
    await (await session).leave();
  });

  it('ends with off after on, off, on and off', async () => {
    const microphone = hold();
    answering.microphone = microphone.until;
    const { choice, session } = join({ micOn: true, cameraOn: false });
    await settle();
    for (const micOn of [false, true, false]) choice.press({ micOn });
    microphone.release();
    expect(await shown(session)).toEqual(NONE);
    await settle();
    expect(live()).toEqual([]);
    await (await session).leave();
  });
});

describe('a microphone that is still going off when the camera is there', () => {
  /** The microphone is on, its switch-off waits, and the camera has just come on. */
  async function joinWithSwitchOff(options: Partial<MediaConnectOptions> = {}) {
    const camera = hold();
    const off = hold();
    answering.camera = camera.until;
    turningOff = [off.until];
    const { choice, session } = join(BOTH, options);
    let isOpen = false;
    void session.then(() => { isOpen = true; });
    await settle();
    choice.press({ micOn: false });
    return { session, off, camera, isOpen: () => isOpen };
  }

  it('is waited for', async () => {
    const { session, off, camera, isOpen } = await joinWithSwitchOff();
    camera.release();
    await settle();
    expect(isOpen()).toBe(false);
    off.release();
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    expect(live()).toEqual(['camera']);
    await (await session).leave();
  });

  it('reads as on when it could not be turned off, and a mute by the host is seen', async () => {
    const { session, off, camera } = await joinWithSwitchOff();
    camera.release();
    await settle();
    off.fail();
    expect(await shown(session)).toEqual(BOTH);
    const own = room.localParticipant;
    room.emit(realClient.RoomEvent.TrackMuted, own.getTrackPublication(realClient.Track.Source.Microphone)!, own);
    expect((await session).getSnapshot().mutedByHost).toBe(true);
    await (await session).leave();
  });

  it('is waited for as well when the page holds the devices by then', async () => {
    let mayPublish = true;
    const { session, off, camera, isOpen } = await joinWithSwitchOff({
      suppressAutoPublishIfRecording: true, isRecordingConsented: () => mayPublish,
    });
    mayPublish = false;
    camera.release();
    await settle();
    expect(isOpen()).toBe(false);
    off.fail();
    expect(await shown(session)).toEqual(NONE);
    expect(live()).toEqual([]);
    await (await session).leave();
  });

  it('is off before the notice about a recording opens, also when the first try failed', async () => {
    const { session, off, camera } = await joinWithSwitchOff();
    camera.release();
    await settle();
    off.fail();
    const consent = createSessionConsentState();
    const at = '2026-12-14T10:00:00.000Z';
    const activeRecording = { id: 'rec-1', sessionNumber: 1, status: 'recording', startedBy: 'host-1', startedAt: at, updatedAt: at, isConsentEnforced: false };
    const meeting = { id: 'meeting-1', kind: 'instant', updatedAt: at, activeRecording } as unknown as MeetingDetail;
    const prompt = await applyInitialConnectRecordingGate({
      session: await session, meeting, meetingId: meeting.id, epoch: 0,
      prefs: { micOn: false, cameraOn: true }, consent, detailFetched: null,
    });
    expect(prompt?.reason).toBe('connect_race');
    expect(live()).toEqual([]);
    expect(consent.pendingConnectRestore).toEqual({ micOn: false, cameraOn: true });
    await (await session).leave();
  });

  it('does not hold the join when the browser refused it', async () => {
    const microphone = hold();
    answering.microphone = microphone.until;
    refused.add('microphone');
    const { choice, session } = join({ micOn: true, cameraOn: false });
    await settle();
    choice.press({ micOn: false });
    const began = Date.now();
    microphone.release();
    expect(await shown(session)).toEqual(NONE);
    expect(Date.now() - began).toBeLessThan(2000);
    await (await session).leave();
  });
});

describe('what the switches do not change', () => {
  it('opens nothing that is switched on while the page waits for an answer about the recording', async () => {
    let mayPublish = true;
    const microphone = hold();
    answering.microphone = microphone.until;
    const { choice, session } = join(
      { micOn: true, cameraOn: false },
      { suppressAutoPublishIfRecording: true, isRecordingConsented: () => mayPublish }
    );
    await settle();
    mayPublish = false;
    choice.press({ cameraOn: true });
    microphone.release();
    expect(await shown(session)).toEqual(NONE);
    expect(asked).toEqual(['microphone']);
    expect(live()).toEqual([]);
    await (await session).leave();
  });

  it('does not follow the switches once the call is open', async () => {
    const { choice, session } = join(BOTH);
    await session;
    expect(choice.listeners.size).toBe(0);
    await (await session).leave();
  });
});
