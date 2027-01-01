// The devices of a call go on by what the switches show at that moment, not as they were when the connection began.
// The room and its participant are the real client's; `publish` and the capture of a device are stand-ins.
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { DeviceChoice, MediaConnectOptions } from '../mediaSession';
import { applyInitialConnectRecordingGate, createSessionConsentState } from '../../../modules/meetings/state/recordingConsentFlow';
import { restoreSessionTracks } from '../../../modules/meetings/state/consentSessionTracks';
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
/** Everything the browser was asked to put on the first sender of each device after its own track, with `null` for none. */
let given: Record<string, (string | null)[]> = {};
/** Every switch-on of the microphone that reached the client. */
let microphoneOns = 0;
/** What the client waits for before it turns the microphone off. A rejection fails that call and leaves the device on. */
let turningOff: Promise<void>[] = [];

const noteGiven = (sender: RTCRtpSender, { source }: { source: string }) => {
  const calls: (string | null)[] = [];
  given[source] ??= calls;
  const put = sender.replaceTrack.bind(sender);
  sender.replaceTrack = (track) => {
    calls.push(track?.id ?? null);
    return put(track);
  };
};

const JoinedRoom = joinedRoom(realClient, (joined, standIns) => {
  room = joined;
  client = standIns;
  Object.assign(joined, { connect: () => connecting });
  const { participant } = standIns;
  // Heard before the session hears of the sender, so this sees what the session lets through to the browser.
  joined.localParticipant.on('localSenderCreated', noteGiven);
  // As the client's own publications do: the room hears of each track that is muted or unmuted, whoever did it.
  const { TrackMuted, TrackUnmuted } = realClient.RoomEvent;
  joined.localParticipant.on('localTrackPublished', (publication) => {
    publication.track?.on('muted', () => { joined.emit(TrackMuted, publication, joined.localParticipant); });
    publication.track?.on('unmuted', () => { joined.emit(TrackUnmuted, publication, joined.localParticipant); });
  });
  const createTracks = participant.createTracks as (options: { video?: unknown }) => Promise<unknown>;
  const setMicrophone = participant.setMicrophoneEnabled.bind(participant);
  participant.setMicrophoneEnabled = async (on) => {
    if (on) microphoneOns += 1;
    else await turningOff.shift();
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
  microphoneOns = 0;
  given = {};
  refused = new Set();
  resetRecordingConsent();
});

const { createLiveKitAdapter } = await import('../livekitSession');
const { openDevices } = await import('../openDevices');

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
  const sent = () => client.sender('microphone').track?.id ?? null;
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
    const givenAtPress = [...given.microphone];
    return { choice, session, off, camera, givenAtPress, isOpen: () => isOpen };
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

  it('leaves its sender in the step of the press, and stays off it when it could not be turned off', async () => {
    const { session, off, camera, givenAtPress } = await joinWithSwitchOff();
    expect(givenAtPress).toEqual([null]);
    off.fail();
    await settle();
    expect(sent()).toBeNull();
    camera.release();
    await session;
    expect(sent()).toBeNull();
    expect(given.microphone).toEqual([null]);
    expect(client.sender('camera').track).not.toBeNull();
    expect(given.camera).toEqual([]);
    await (await session).leave();
  });

  it('stays off its sender when sending waits and goes on again, until it is switched on', async () => {
    const { session, off, camera } = await joinWithSwitchOff();
    off.fail();
    camera.release();
    const opened = await session;
    const recording = {};
    await opened.pauseSending!(recording);
    expect(await opened.resumeSending!(recording)).toBeUndefined();
    await settle();
    expect(sent()).toBeNull();
    expect(given.microphone.filter((id) => id !== null)).toEqual([]);
    expect(client.sender('camera').track).not.toBeNull();
    await opened.setMicrophone(true);
    await settle();
    expect(sent()).toBe(client.captured[0].mediaStreamTrack.id);
    await opened.leave();
  });

  for (const end of ['release', 'fail'] as const) {
    const ending = end === 'release' ? 'ended' : 'failed';
    it(`is heard again when it is switched on before the call opens and the switch-off has ${ending}`, async () => {
      const { choice, session, off, camera } = await joinWithSwitchOff();
      choice.press({ micOn: true });
      camera.release();
      await settle();
      expect(sent()).toBeNull();
      off[end]();
      expect(await shown(session)).toEqual(BOTH);
      await settle();
      expect(sent()).toBe(client.captured[0].mediaStreamTrack.id);
      expect(live()).toEqual(['microphone', 'camera']);
      // The end of a wait names every device whose sender lacks its track.
      const recording = {};
      await (await session).pauseSending!(recording);
      expect(await (await session).resumeSending!(recording)).toBeUndefined();
      await (await session).leave();
    });

    it(`is not turned on again when the page may not open devices by the time the switch-off has ${ending}`, async () => {
      let mayPublish = true;
      const { choice, session, off, camera } = await joinWithSwitchOff({
        suppressAutoPublishIfRecording: true, isRecordingConsented: () => mayPublish,
      });
      choice.press({ micOn: true });
      camera.release();
      await settle();
      mayPublish = false;
      off[end]();
      expect(await shown(session)).toEqual(NONE);
      expect(microphoneOns).toBe(1);
      expect(live()).toEqual([]);
      expect(given.microphone.filter((id) => id !== null)).toEqual([]);
      await (await session).leave();
    });
  }

  it('is not touched when only the other device is switched off', async () => {
    const camera = hold();
    answering.camera = camera.until;
    const { choice, session } = join(BOTH);
    await settle();
    choice.press({ cameraOn: false });
    camera.release();
    expect(await shown(session)).toEqual({ micOn: true, cameraOn: false });
    expect(given.microphone).toEqual([]);
    expect(sent()).toBe(client.captured[0].mediaStreamTrack.id);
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
    const activeRecording = { id: 'rec-1', sessionNumber: 1, status: 'recording', startedBy: 'host-1', startedAt: at, updatedAt: at, isConsentEnforced: false, isOptIn: false };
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

describe('the order of the calls for each device', () => {
  type Name = keyof DeviceChoice;
  /** Runs `openDevices` alone, on devices that note each call and wait for the promises that the test gives them. */
  function run(start: DeviceChoice, waits: Partial<Record<`${Name} ${'on' | 'off'}`, Promise<void>[]>>, mayOpen = () => true) {
    const choice = switches(start);
    const calls: string[] = [];
    const turn = (name: Name) => async (on: boolean) => {
      const call = `${name} ${on ? 'on' : 'off'}` as const;
      calls.push(call);
      await waits[call]?.shift();
    };
    const state = { isDone: false };
    const done = openDevices(choice, choice.subscribe, mayOpen, { micOn: turn('micOn'), cameraOn: turn('cameraOn') }).then(() => { state.isDone = true; });
    return { choice, calls, state, done };
  }

  it('asks before the second device whether it may open', async () => {
    let mayOpen = true;
    const microphone = hold();
    const { calls, done } = run(BOTH, { 'micOn on': [microphone.until] }, () => mayOpen);
    mayOpen = false;
    microphone.release();
    await done;
    expect(calls).toEqual(['micOn on', 'micOn off']);
  });

  it('turns off what is on before it waits for another switch-off', async () => {
    let mayOpen = true;
    const camera = hold();
    const off = hold();
    const { choice, calls, state, done } = run(BOTH, { 'cameraOn on': [camera.until], 'micOn off': [off.until] }, () => mayOpen);
    await settle();
    choice.press({ micOn: false });
    mayOpen = false;
    camera.release();
    await settle();
    expect(calls).toEqual(['micOn on', 'cameraOn on', 'micOn off', 'cameraOn off']);
    expect(state.isDone).toBe(false);
    off.release();
    await done;
  });

  it('tries a refused device again when it was switched on after it had to go off', async () => {
    let mayOpen = true;
    const microphone = hold();
    const { choice, calls, done } = run({ micOn: true, cameraOn: false }, { 'micOn on': [microphone.until] }, () => mayOpen);
    mayOpen = false;
    choice.press({});
    choice.press({ micOn: false });
    choice.press({ micOn: true });
    mayOpen = true;
    microphone.fail();
    await done;
    expect(calls).toEqual(['micOn on', 'micOn off', 'cameraOn off', 'micOn on']);
  });

  it('turns the first device off before it turns the second one off by its switch', async () => {
    let mayOpen = true;
    const microphone = hold();
    const off = hold();
    const { choice, calls, done } = run(BOTH, { 'micOn on': [microphone.until], 'cameraOn off': [off.until] }, () => mayOpen);
    choice.press({ cameraOn: false });
    mayOpen = false;
    microphone.release();
    await settle();
    expect(calls).toEqual(['micOn on', 'micOn off', 'cameraOn off']);
    off.release();
    await done;
  });

  it('turns a device on again only after its switch-off, and waits for that one when the browser refuses the device', async () => {
    const camera = hold();
    const off = hold();
    const again = hold();
    const { choice, calls, state, done } = run(BOTH, {
      'micOn on': [Promise.resolve(), again.until], 'micOn off': [off.until], 'cameraOn on': [camera.until],
    });
    await settle();
    choice.press({ micOn: false });
    choice.press({ micOn: true });
    camera.release();
    await settle();
    expect(calls).toEqual(['micOn on', 'cameraOn on', 'micOn off']);
    expect(state.isDone).toBe(false);
    off.release();
    await settle();
    again.fail();
    await done;
    expect(calls).toEqual(['micOn on', 'cameraOn on', 'micOn off', 'micOn on']);
  });

  it('asks again after the switch-off of a refused device, before it tries that device once more', async () => {
    let mayOpen = true;
    const microphone = hold();
    const off = hold();
    const { choice, calls, done } = run({ micOn: true, cameraOn: false }, { 'micOn on': [microphone.until], 'micOn off': [off.until] }, () => mayOpen);
    choice.press({ micOn: false });
    choice.press({ micOn: true });
    microphone.fail();
    await settle();
    mayOpen = false;
    off.release();
    await done;
    expect(calls).toEqual(['micOn on', 'micOn off', 'cameraOn off']);
  });
});

describe('a recording that starts while the call opens', () => {
  /** The server's word on the recording, through the client's own handling of it. */
  const record = (activeRecording: boolean) => {
    (room as unknown as { engine: { emit(event: string, info: object): boolean } }).engine.emit('roomUpdate', { sid: 'RM_1', metadata: '', activeRecording });
    expect(room.isRecording).toBe(activeRecording);
  };
  /** The browser was asked to empty the sender, and for nothing else since. */
  const isEmptied = (device: Device) => given[device].length > 0 && given[device].every((id) => id === null);
  const carries = (device: Device) => client.sender(device).track?.id ?? null;
  const captureOf = (device: Device) => client.captured.findLast((track) => track.source === device)!.mediaStreamTrack.id;

  /** Joins a meeting whose recordings the person has not agreed to. */
  function joinMeeting(start = BOTH) {
    const consent = { isGiven: false };
    const joined = join(start, {
      suppressAutoPublishIfRecording: true, isRecordingConsented: (isRecordingNow) => consent.isGiven || !isRecordingNow,
    });
    return { ...joined, consent };
  }

  /** The microphone is on and the browser asks about the camera. */
  async function joinWithCameraQuestion() {
    const camera = hold();
    answering.camera = camera.until;
    const joined = joinMeeting();
    await settle();
    expect(given.microphone).toEqual([]);
    return { ...joined, camera };
  }

  it('empties the sender of the camera at once, while the microphone is still going off', async () => {
    const off = hold();
    turningOff = [off.until];
    const { choice, session, camera } = await joinWithCameraQuestion();
    choice.press({ micOn: false });
    camera.release();
    await settle();
    expect(carries('camera')).toBe(captureOf('camera'));
    record(true);
    expect(isEmptied('camera')).toBe(true);
    await settle();
    expect(live()).toEqual(['microphone']);
    expect(carries('microphone')).toBeNull();
    off.release();
    expect(await shown(session)).toEqual(NONE);
    expect(live()).toEqual([]);
    await (await session).leave();
  });

  it('empties the sender of the microphone at once, and announces nothing of the camera when the browser has answered', async () => {
    const { session, camera } = await joinWithCameraQuestion();
    record(true);
    expect(isEmptied('microphone')).toBe(true);
    await settle();
    expect(live()).toEqual([]);
    const answered = Date.now();
    camera.release();
    expect(await shown(session)).toEqual(NONE);
    expect(Date.now() - answered).toBeLessThan(1000);
    expect(client.announced).toEqual(['microphone']);
    expect(live()).toEqual([]);
    expect((await session).getSnapshot().mutedByHost).toBe(false);
    await (await session).leave();
  });

  it('empties a sender whose track the server has not confirmed', async () => {
    const microphone = hold();
    const confirmed = hold();
    answering.microphone = microphone.until;
    const { choice, session } = joinMeeting();
    await settle();
    choice.press({ cameraOn: false });
    client.confirming.set('microphone', confirmed.until);
    microphone.release();
    await settle();
    expect(given.microphone).toEqual([]);
    record(true);
    expect(isEmptied('microphone')).toBe(true);
    confirmed.release();
    expect(await shown(session)).toEqual(NONE);
    expect(isEmptied('microphone')).toBe(true);
    await (await session).leave();
  });

  it('empties the sender of the camera at once, and ends the wait for a microphone that the browser refused', async () => {
    const microphone = hold();
    answering.microphone = microphone.until;
    refused.add('microphone');
    const { choice, session } = joinMeeting();
    let isOpen = false;
    void session.then(() => { isOpen = true; });
    await settle();
    choice.press({ micOn: false });
    choice.press({ micOn: true });
    microphone.release();
    await settle();
    expect(carries('camera')).toBe(captureOf('camera'));
    expect(isOpen).toBe(false);
    record(true);
    expect(isEmptied('camera')).toBe(true);
    await settle();
    expect(isOpen).toBe(true);
    expect(await shown(session)).toEqual(NONE);
    expect(asked).toEqual(['microphone', 'camera']);
    await (await session).leave();
  });

  for (const end of ['release', 'fail'] as const) {
    it(`gives back what the switches show when it ends before the call opens and the switch-off has ${end === 'release' ? 'ended' : 'failed'}`, async () => {
      const off = hold();
      turningOff = [off.until];
      const { session, camera } = await joinWithCameraQuestion();
      record(true);
      expect(isEmptied('microphone')).toBe(true);
      await settle();
      record(false);
      off[end]();
      camera.release();
      expect(await shown(session)).toEqual(BOTH);
      await settle();
      expect(live().sort()).toEqual(['camera', 'microphone']);
      expect(carries('microphone')).toBe(captureOf('microphone'));
      expect(carries('camera')).toBe(captureOf('camera'));
      await (await session).leave();
    });
  }

  it('leaves a device off that is switched off before it ends', async () => {
    const { choice, session, camera } = await joinWithCameraQuestion();
    record(true);
    choice.press({ micOn: false });
    record(false);
    camera.release();
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    expect(isEmptied('microphone')).toBe(true);
    await (await session).leave();
  });

  it('does not ask the browser again for a device that it refused meanwhile', async () => {
    refused.add('camera');
    const { session, camera } = await joinWithCameraQuestion();
    record(true);
    await settle();
    record(false);
    camera.release();
    expect(await shown(session)).toEqual({ micOn: true, cameraOn: false });
    expect(asked).toEqual(['microphone', 'camera']);
    await (await session).leave();
  });

  it('gives back the choice with Stay, and both are heard and seen again', async () => {
    const { choice, session, camera, consent } = await joinWithCameraQuestion();
    record(true);
    expect(isEmptied('microphone')).toBe(true);
    camera.release();
    const opened = await session;
    expect(await shown(session)).toEqual(NONE);
    consent.isGiven = true;
    await restoreSessionTracks(opened, { micOn: choice.micOn, cameraOn: choice.cameraOn }, () => true);
    await settle();
    expect(await shown(session)).toEqual(BOTH);
    expect(carries('microphone')).toBe(captureOf('microphone'));
    expect(carries('camera')).toBe(captureOf('camera'));
    await opened.leave();
  });

  it('counts from the word of the page as well, while another device is still going off', async () => {
    let mayPublish = true;
    const off = hold();
    turningOff = [off.until];
    const { choice, session } = join(BOTH, { suppressAutoPublishIfRecording: true, isRecordingConsented: () => mayPublish });
    const camera = hold();
    answering.camera = camera.until;
    await settle();
    choice.press({ micOn: false });
    camera.release();
    await settle();
    expect(carries('camera')).toBe(captureOf('camera'));
    mayPublish = false;
    choice.press({});
    expect(isEmptied('camera')).toBe(true);
    await settle();
    expect(live()).toEqual(['microphone']);
    mayPublish = true;
    choice.press({});
    off.release();
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    await settle();
    expect(carries('camera')).toBe(captureOf('camera'));
    await (await session).leave();
  });

  it('does not touch a call from chat', async () => {
    const camera = hold();
    answering.camera = camera.until;
    const { session } = join(BOTH, { suppressAutoPublishIfRecording: false, isRecordingConsented: () => false });
    await settle();
    record(true);
    camera.release();
    expect(await shown(session)).toEqual(BOTH);
    expect([given.microphone, given.camera]).toEqual([[], []]);
    await (await session).leave();
  });

  it('is left to the page once the call is open', async () => {
    const { session } = joinMeeting();
    await session;
    record(true);
    await settle();
    expect(await shown(session)).toEqual(BOTH);
    expect([given.microphone, given.camera]).toEqual([[], []]);
    await (await session).leave();
  });
});

describe('a microphone that the host mutes while the call opens', () => {
  type Engine = { engine: { emit(event: string, ...args: unknown[]): boolean } };
  /** The server's word to this client, through the client's own handling of it. */
  const mute = () => (room as unknown as Engine).engine.emit('remoteMute', 'microphone', true);
  const record = (activeRecording: boolean) => {
    (room as unknown as Engine).engine.emit('roomUpdate', { sid: 'RM_1', metadata: '', activeRecording });
  };

  /** The microphone is on, and the browser asks about the camera. */
  async function joinMeeting() {
    const camera = hold();
    answering.camera = camera.until;
    const joined = join(BOTH, { suppressAutoPublishIfRecording: true, isRecordingConsented: (isRecordingNow) => !isRecordingNow });
    await settle();
    expect(live()).toEqual(['microphone']);
    return { ...joined, camera };
  }
  async function expectMuted(session: ReturnType<typeof join>['session']) {
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    expect((await session).getSnapshot().mutedByHost).toBe(true);
    expect(live()).toEqual(['camera']);
    expect(microphoneOns).toBe(1);
    await (await session).leave();
  }

  it('stays off when a recording starts and ends after that', async () => {
    const { session, camera } = await joinMeeting();
    mute();
    await settle();
    record(true);
    await settle();
    record(false);
    camera.release();
    await expectMuted(session);
  });

  for (const end of ['release', 'fail'] as const) {
    it(`stays off when it was still going off for a recording, and that has ${end === 'release' ? 'ended' : 'failed'}`, async () => {
      const off = hold();
      turningOff = [off.until];
      const { session, camera } = await joinMeeting();
      record(true);
      await settle();
      mute();
      record(false);
      off[end]();
      camera.release();
      await expectMuted(session);
    });
  }

  it('stays off when it was switched on again before that', async () => {
    const off = hold();
    turningOff = [off.until];
    const { choice, session, camera } = await joinMeeting();
    choice.press({ micOn: false });
    choice.press({ micOn: true });
    mute();
    off.release();
    camera.release();
    await expectMuted(session);
  });

  it('stays off as well when the client made a new engine while it connected', async () => {
    const connection = hold();
    connecting = connection.until;
    const camera = hold();
    answering.camera = camera.until;
    const { session } = join(BOTH, { suppressAutoPublishIfRecording: true, isRecordingConsented: (isRecordingNow) => !isRecordingNow });
    await settle();
    const joining = room as unknown as { engine: { client: object }; recreateEngine(): void };
    const first = joining.engine;
    joining.recreateEngine();
    expect(joining.engine).not.toBe(first);
    Object.defineProperty(joining.engine.client, 'currentState', { value: 1 }); // connected
    connection.release();
    await settle();
    expect(live()).toEqual(['microphone']);
    record(true);
    mute();
    record(false);
    camera.release();
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    expect(microphoneOns).toBe(1);
    const opened = await session;
    expect(opened.getSnapshot().mutedByHost).toBe(true);
    await opened.setMicrophone(true);
    expect(await shown(session)).toEqual(BOTH);
    expect(live().sort()).toEqual(['camera', 'microphone']);
    await opened.leave();
  });

  it('goes on again when it is switched on after that', async () => {
    const { choice, session, camera } = await joinMeeting();
    mute();
    await settle();
    choice.press({ micOn: false });
    choice.press({ micOn: true });
    camera.release();
    expect(await shown(session)).toEqual(BOTH);
    expect((await session).getSnapshot().mutedByHost).toBe(false);
    await settle();
    expect(client.sender('microphone').track?.id).toBe(client.captured[0].mediaStreamTrack.id);
    await (await session).leave();
  });

  it('does not read as muted by the host when its switch was off already', async () => {
    const { choice, session, camera } = await joinMeeting();
    choice.press({ micOn: false });
    mute();
    camera.release();
    expect(await shown(session)).toEqual({ micOn: false, cameraOn: true });
    expect((await session).getSnapshot().mutedByHost).toBe(false);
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
