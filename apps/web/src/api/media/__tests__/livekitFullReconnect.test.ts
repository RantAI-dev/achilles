// What a media session publishes through a full reconnect, in a room that publishes its local tracks again before
// it reports `Reconnected`, as livekit-client does.
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const realClient = { ...(await import('livekit-client')) };
const { ConnectionState, LocalAudioTrack, LocalTrackPublication, LocalVideoTrack, RoomEvent, Track } = realClient;
const { Microphone, Camera, ScreenShare, ScreenShareAudio } = Track.Source;

const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 5); });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

interface FakeTrack {
  source: string; isMuted: boolean; processor?: { name: string }; getProcessor(): unknown;
  kind: string; mediaStreamTrack: { id: string; readyState: string }; stop(): void;
}

class FakeLocalParticipant {
  identity = 'alex-morgan';
  sid = 'PA_1';
  tracks = new Map<string, FakeTrack>();
  /** The calls the session makes, with the time they are made and not the time they end. */
  calls: string[] = [];
  /** Holds back a source on its way off, or the camera on its way on. */
  offGates = new Map<string, Promise<void>>();
  cameraOnGate: Promise<void> | null = null;
  processor: { name: string } | undefined;
  private publishing = new Map<string, Promise<void>>();
  constructor(private readonly room: FakeRoom) {}

  private isLive(source: string) { return this.tracks.get(source)?.isMuted === false; }
  get isMicrophoneEnabled() { return this.isLive(Microphone); }
  get isCameraEnabled() { return this.isLive(Camera); }
  get isScreenShareEnabled() { return this.isLive(ScreenShare); }
  getTrackPublication(source: string) {
    const track = this.tracks.get(source);
    return track && { source, track };
  }
  live() { return [...this.tracks.values()].filter((t) => !t.isMuted).map((t) => t.source); }

  private addLive(source: string) {
    const processor = source === Camera ? this.processor : undefined;
    const mediaStreamTrack = { id: source, readyState: 'live' };
    this.tracks.set(source, {
      source, isMuted: false, processor, getProcessor: () => processor, mediaStreamTrack,
      kind: source === Camera || source === ScreenShare ? 'video' : 'audio', stop: () => { mediaStreamTrack.readyState = 'ended'; },
    });
    this.room.emit(RoomEvent.LocalTrackPublished, { source }, this);
  }
  private async turnOn(source: string, until: Promise<void> | null = null) {
    const track = this.tracks.get(source);
    if (track) {
      track.isMuted = false;
      this.room.emit(RoomEvent.TrackUnmuted, { source }, this);
      return;
    }
    const published = Promise.resolve(until).then(() => this.addLive(source));
    this.publishing.set(source, published);
    await published;
    this.publishing.delete(source);
  }
  /** As in the kit: it waits for a publication under way, and its event goes out at once in any state. */
  private async turnOff(source: string) {
    await this.offGates.get(source);
    if (!this.tracks.has(source)) await this.publishing.get(source);
    const track = this.tracks.get(source);
    if (!track || track.isMuted) return;
    track.isMuted = true;
    this.room.emit(RoomEvent.TrackMuted, { source }, this);
  }
  private called(device: string, on: boolean) { this.calls.push(`${device} ${on ? 'on' : 'off'}`); }
  async setMicrophoneEnabled(on: boolean) {
    this.called('mic', on);
    await (on ? this.turnOn(Microphone) : this.turnOff(Microphone));
  }
  async setCameraEnabled(on: boolean) {
    this.called('camera', on);
    await (on ? this.turnOn(Camera, this.cameraOnGate) : this.turnOff(Camera));
  }
  async setScreenShareEnabled(on: boolean) {
    this.called('share', on);
    if (!on) await this.offGates.get(ScreenShare);
    for (const source of [ScreenShare, ScreenShareAudio]) {
      if (on) this.addLive(source);
      else if (this.tracks.delete(source)) this.room.emit(RoomEvent.LocalTrackUnpublished, { source }, this);
    }
  }
  async unpublishTrack(track: FakeTrack) { this.tracks.delete(track.source); }
  async publishData() {}
  /** Where every track goes out. The media session puts its own question in front of it. */
  publish = async (track: FakeTrack): Promise<{ trackSid: string } | undefined> => {
    this.tracks.set(track.source, track);
    this.room.emit(RoomEvent.LocalTrackPublished, { source: track.source }, this);
    return { trackSid: track.source };
  };
  publishTrack = (track: FakeTrack) => this.publish(track);
  /** The kit takes every track it still has from the old connection and publishes it on the new one. */
  async republishAllTracks() {
    const tracks = [...this.tracks.values()];
    this.tracks.clear();
    await Promise.all(tracks.map((track) => this.publish(track)));
    this.room.published.push(this.live());
  }
}

interface RoomParticipant { republishAllTracks(): Promise<void>; publishData(...args: unknown[]): Promise<void> }

class FakeRoom {
  static last: FakeRoom;
  static makeLocal: (room: FakeRoom) => RoomParticipant = (room) => new FakeLocalParticipant(room);
  state: string = ConnectionState.Disconnected;
  isRecording = false;
  activeSpeakers: unknown[] = [];
  remoteParticipants = new Map();
  /** For each time the kit published the local tracks again: the ones that went out with media. */
  published: string[][] = [];
  localParticipant: RoomParticipant = FakeRoom.makeLocal(this);
  /** The offer names every track at once, so no track waits for the one before it. */
  engine = { pcManager: { publisher: { getLocalDescription: () => ({ sdp: 'microphone camera screen_share screen_share_audio mic sound' }) } } };
  private handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  constructor() { FakeRoom.last = this; }
  on(event: string, fn: (...args: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  emit(event: string, ...args: unknown[]) { for (const fn of this.handlers.get(event) ?? []) fn(...args); }
  to(state: string) {
    this.state = state;
    this.emit(RoomEvent.ConnectionStateChanged, state);
  }
  async connect() { this.state = ConnectionState.Connected; }
  async disconnect() {
    this.state = ConnectionState.Disconnected;
    this.emit(RoomEvent.Disconnected, realClient.DisconnectReason.CLIENT_INITIATED);
  }
  beginRestart() {
    this.to(ConnectionState.Reconnecting);
    this.emit(RoomEvent.Reconnecting);
  }
  async endRestart() {
    await this.localParticipant.republishAllTracks();
    this.to(ConnectionState.Connected);
    this.emit(RoomEvent.Reconnected);
  }
}

mock.module('livekit-client', () => ({ ...realClient, Room: FakeRoom }));
afterAll(() => { mock.module('livekit-client', () => realClient); });

const { createLiveKitAdapter } = await import('../livekitSession');

const baseOptions = {
  serverUrl: 'wss://livekit.achilles.local', token: 'jwt-token-1', identity: 'alex-morgan', userId: 'user-alex',
  meetingId: 'meeting-1', micOn: true, cameraOn: true, suppressAutoPublishIfRecording: true,
};
type Options = Parameters<ReturnType<typeof createLiveKitAdapter>['connect']>[0];

async function join(options: Partial<Options> = {}) {
  const session = await createLiveKitAdapter().connect({ ...baseOptions, ...options });
  const room = FakeRoom.last;
  const devices = () => {
    const local = session.getSnapshot().participants.find((p) => p.isLocal)!;
    const on = [local.micOn && 'mic', local.cameraOn && 'camera', local.screenSharing && 'share', local.screenShareAudioOn && 'sound'];
    return on.filter(Boolean).join(' ') || 'nothing';
  };
  return { session, room, devices };
}

/** Everything on, with an answer the test sets and a log of what the page is asked and shown. */
async function allOn(options: Partial<Options> = {}) {
  const page = { mayPublish: true };
  const log: string[] = [];
  const joined = await join({
    isRecordingConsented: (_roomIsRecording, afterReconnect) => {
      if (afterReconnect) log.push('asked');
      return page.mayPublish;
    },
    ...options,
  });
  const { session, room, devices } = joined;
  const local = room.localParticipant as FakeLocalParticipant;
  await session.setScreenShare(true);
  expect(devices()).toBe('mic camera share sound');
  local.calls.length = 0;
  session.subscribe(() => { log.push(`${session.getSnapshot().connection}: ${devices()}`); });
  return { ...joined, local, page, log };
}

beforeEach(() => { FakeRoom.makeLocal = (room) => new FakeLocalParticipant(room); });

describe('when a full reconnect begins', () => {
  it('shows the cut with the devices as they were, then asks, then turns every device off', async () => {
    const { session, room, local, page, log } = await allOn();
    // The page has seen the link as lost already, so only the cut itself is news to it.
    room.emit(RoomEvent.ConnectionQualityChanged, realClient.ConnectionQuality.Lost, local);
    log.length = 0;
    page.mayPublish = false;
    room.to(ConnectionState.Reconnecting);
    expect(log).toEqual(['reconnecting: mic camera share sound', 'asked']);
    await settle();
    expect(local.calls.toSorted()).toEqual(['camera off', 'mic off', 'share off']);
    expect(log.at(-1)).toBe('reconnecting: nothing');
    await session.leave();
  });

  it('shows the devices once more when all of them are off', async () => {
    const { session, room, local, page, log } = await allOn();
    // A track that is muted already goes off without an event.
    local.tracks.get(Microphone)!.isMuted = true;
    const camera = gate();
    local.offGates.set(Camera, camera.wait);
    page.mayPublish = false;
    room.beginRestart();
    await settle();
    local.tracks.get(Camera)!.isMuted = true;
    log.length = 0;
    camera.open();
    await settle();
    expect(log).toEqual(['reconnecting: nothing']);
    await session.leave();
  });

  for (const [slow, source, rest] of [
    ['microphone', Microphone, [Microphone]], ['camera', Camera, [Camera]], ['shared screen', ScreenShare, [ScreenShare, ScreenShareAudio]],
  ] as const) {
    it(`does not wait for the ${slow} to turn the others off`, async () => {
      const { session, room, local, page, devices } = await allOn();
      const held = gate();
      local.offGates.set(source, held.wait);
      page.mayPublish = false;
      room.beginRestart();
      await settle();
      // It counts as off for the page while its track is still there.
      expect([local.live(), devices()]).toEqual([[...rest], 'nothing']);
      held.open();
      await settle();
      expect([local.live(), devices()]).toEqual([[], 'nothing']);
      await session.leave();
    });
  }

  it('leaves the devices on when the page allows it', async () => {
    const { session, room, local, log } = await allOn();
    room.beginRestart();
    await settle();
    await room.endRestart();
    await settle();
    expect([local.calls, room.published, local.live().toSorted()]).toEqual([[], [[]], [Camera, Microphone, ScreenShare, ScreenShareAudio]]);
    expect(log.filter((entry) => entry === 'asked')).toHaveLength(2);
    await session.leave();
  });

  for (const [isRecording, suppress, left] of [
    [true, true, 'nothing'], [false, true, 'mic camera share sound'], [true, false, 'mic camera share sound'],
  ] as const) {
    it(`goes by the room when no page answers (recording ${isRecording}, suppressed ${suppress})`, async () => {
      const { session, room, devices } = await allOn({
        isRecordingConsented: undefined, suppressAutoPublishIfRecording: suppress,
      });
      room.isRecording = isRecording;
      room.emit(RoomEvent.RecordingStatusChanged, isRecording);
      room.beginRestart();
      await settle();
      expect(devices()).toBe(left);
      await session.leave();
    });
  }

  it('turns nothing off when the connection only resumes', async () => {
    const { session, room, local, page, log, devices } = await allOn();
    page.mayPublish = false;
    room.to(ConnectionState.SignalReconnecting);
    await settle();
    expect([local.calls, devices()]).toEqual([[], 'mic camera share sound']);
    expect(log).not.toContain('asked');
    room.beginRestart();
    await settle();
    expect(devices()).toBe('nothing');
    await session.leave();
  });

  it('turns a camera with a processor off like any other', async () => {
    const { session, room, local, page } = await allOn();
    local.processor = { name: 'background-blur' };
    local.tracks.delete(Camera);
    await session.setCamera(true);
    expect(local.tracks.get(Camera)?.getProcessor()).toEqual({ name: 'background-blur' });
    page.mayPublish = false;
    room.beginRestart();
    await settle();
    await room.endRestart();
    await settle();
    expect([local.tracks.get(Camera)?.isMuted, room.published]).toEqual([true, [[]]]);
    await session.leave();
  });
});

describe('until the page has answered', () => {
  it('publishes no track with media again', async () => {
    const { session, room, page, devices } = await allOn();
    page.mayPublish = false;
    for (let i = 0; i < 2; i += 1) {
      room.beginRestart();
      await settle();
      await room.endRestart();
      await settle();
    }
    expect([room.published, devices()]).toEqual([[[], []], 'nothing']);
    expect(session.getSnapshot()).toMatchObject({ reconnectEpoch: 2, mutedByHost: false });
    await session.leave();
  });

  it('has a camera off that was switched on just before the cut and arrives during it', async () => {
    const { session, room, local, page } = await allOn();
    local.tracks.delete(Camera);
    const camera = gate();
    local.cameraOnGate = camera.wait;
    const turning = session.setCamera(true);
    page.mayPublish = false;
    room.beginRestart();
    await settle();
    camera.open();
    await turning;
    await settle();
    expect(local.tracks.get(Camera)?.isMuted).toBe(true);
    await room.endRestart();
    expect(room.published).toEqual([[]]);
    await session.leave();
  });
});

describe('the question whether a device may go out', () => {
  it('is asked with what the room says at that moment, also before the event about it has come', async () => {
    const asked: boolean[] = [];
    const { session, room, devices } = await join({
      micOn: false, cameraOn: false,
      isRecordingConsented: (roomIsRecording) => { asked.push(roomIsRecording); return !roomIsRecording; },
    });
    room.isRecording = true;
    asked.length = 0;
    await session.setMicrophone(true);
    await session.setCamera(true);
    await settle();
    expect([devices(), asked.length > 0 && asked.every(Boolean)]).toEqual(['nothing', true]);
    await session.leave();
  });
});

describe('the report of a reconnect', () => {
  /** The connection is back, and the camera is still on its way off. */
  async function goingOff() {
    const joined = await allOn();
    const camera = gate();
    joined.local.offGates.set(Camera, camera.wait);
    joined.page.mayPublish = false;
    joined.room.beginRestart();
    await joined.room.endRestart();
    await settle();
    expect(joined.session.getSnapshot().reconnectEpoch).toBe(0);
    return { ...joined, camera };
  }

  for (const state of [ConnectionState.Reconnecting, ConnectionState.SignalReconnecting]) {
    it(`does not come once the next cut has begun (${state})`, async () => {
      const { session, room, camera } = await goingOff();
      room.to(state);
      camera.open();
      await settle();
      expect(session.getSnapshot()).toMatchObject({ connection: 'reconnecting', reconnectEpoch: 0 });
      await room.endRestart();
      await settle();
      expect(session.getSnapshot()).toMatchObject({ connection: 'connected', reconnectEpoch: 1 });
      await session.leave();
    });
  }

  for (const how of ['leave', 'disconnect'] as const) {
    it(`does not come once the session has ended (${how})`, async () => {
      const { session, room, camera } = await goingOff();
      const leaving = how === 'leave' ? session.leave() : room.disconnect();
      camera.open();
      await leaving;
      await settle();
      expect(session.getSnapshot()).toMatchObject({ connection: 'disconnected', reconnectEpoch: 0 });
      await session.leave();
    });
  }

  it('does not come for a connection that is back after leaving', async () => {
    const { session, room, log } = await allOn();
    room.beginRestart();
    const leaving = session.leave();
    log.length = 0;
    room.emit(RoomEvent.Reconnected);
    await leaving;
    expect([log.includes('asked'), session.getSnapshot().reconnectEpoch]).toEqual([false, 0]);
  });

  it('leaves no timer behind when the devices are off in time', async () => {
    const { session, room, page } = await allOn();
    page.mayPublish = false;
    const running = new Set<unknown>();
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    try {
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        const timer = set(fn, ms);
        if (ms === 1000) running.add(timer);
        return timer;
      }) as typeof set;
      globalThis.clearTimeout = ((timer: Parameters<typeof clear>[0]) => { running.delete(timer); clear(timer); }) as typeof clear;
      room.beginRestart();
      await room.endRestart();
      expect(running.size).toBe(1);
      await settle();
      expect([session.getSnapshot().reconnectEpoch, running.size]).toEqual([1, 0]);
    } finally {
      Object.assign(globalThis, { setTimeout: set, clearTimeout: clear });
    }
    await session.leave();
  });
});

describe('when the session ends during a full reconnect', () => {
  for (const how of ['leave', 'disconnect'] as const) {
    it(`turns nothing on again and throws nothing (${how})`, async () => {
      const { session, room, local, page, log } = await allOn();
      const failing = Promise.withResolvers<void>();
      failing.promise.catch(() => {});
      for (const source of [Microphone, Camera, ScreenShare]) local.offGates.set(source, failing.promise);
      page.mayPublish = false;
      room.beginRestart();
      if (how === 'leave') {
        await session.leave();
      } else {
        room.state = ConnectionState.Disconnected;
        room.emit(RoomEvent.Disconnected);
      }
      failing.reject(new Error('the room is gone'));
      page.mayPublish = true;
      log.length = 0;
      await settle();
      expect(local.calls.filter((call) => call.endsWith('on'))).toEqual([]);
      expect(session.getSnapshot().connection).toBe('disconnected');
      expect(log).not.toContain('asked');
      await session.leave();
    });
  }

  it('asks nothing when the reconnect begins after leaving', async () => {
    const { session, room, local, log } = await allOn();
    const leaving = session.leave();
    room.beginRestart();
    await leaving;
    expect([local.calls, log.includes('asked')]).toEqual([[], false]);
  });
});

/** Only what a kit track reads of a browser track. */
class BrowserTrack extends EventTarget {
  enabled = true;
  muted = false;
  readyState = 'live';
  constructor(readonly kind: 'audio' | 'video', readonly id: string) { super(); }
  getConstraints() { return {}; }
  getSettings() { return { width: 640, height: 360 }; }
  stop() { this.readyState = 'ended'; }
}

// Real here: the local participant of a kit room with setMicrophoneEnabled, setCameraEnabled, setScreenShareEnabled,
// unpublishTrack and republishAllTracks, the tracks with mute(), and their publications.
// Stubbed: the browser's MediaStreamTrack and MediaStream, the room around the participant (that one never connects),
// publishData, restartTrack (it would open the device), and publish (it needs WebRTC), which records what it is given
// and keeps the publication.
describe('with the local participant and tracks of livekit-client', () => {
  const globals = globalThis as Record<string, unknown>;

  async function joinWithKit(run: (kit: {
    room: FakeRoom; page: { mayPublish: boolean }; camera: BrowserTrack; published: string[]; devices: () => string;
  }) => Promise<void>) {
    const before = { MediaStreamTrack: globals.MediaStreamTrack, MediaStream: globals.MediaStream };
    realClient.setLogLevel('warn');
    globals.MediaStreamTrack = BrowserTrack;
    globals.MediaStream = class { constructor(private readonly tracks: unknown[]) {} getTracks() { return this.tracks; } };
    const published: string[] = [];
    const camera = new BrowserTrack('video', 'camera');
    FakeRoom.makeLocal = (room) => {
      const local = new realClient.Room().localParticipant;
      local.identity = 'alex-morgan';
      type Kit = typeof LocalTrackPublication.prototype;
      const inside = local as unknown as {
        addTrackPublication(publication: Kit): void;
        publish(track: NonNullable<Kit['track']>): Promise<Kit>;
        publishOrRepublishTrack(track: NonNullable<Kit['track']>): Promise<Kit>;
      };
      const add = (track: NonNullable<Kit['track']>) => {
        const publication = new LocalTrackPublication(track.kind, { sid: `TR_${track.source}`, name: '' } as never, track);
        publication.source = track.source;
        inside.addTrackPublication(publication);
        return publication;
      };
      inside.publishOrRepublishTrack = (track) => inside.publish(track);
      inside.publish = async (track) => {
        published.push(`${track.source} ${track.isMuted ? 'muted' : 'with media'}`);
        return add(track);
      };
      local.publishData = async () => {};
      const blur = { name: 'background-blur', processedTrack: new BrowserTrack('video', 'blurred'), restart: async () => {} };
      for (const [track, source] of [
        [new LocalAudioTrack(new BrowserTrack('audio', 'mic') as never, {}, false), Microphone],
        [Object.assign(new LocalVideoTrack(camera as never, {}, false), { processor: blur }), Camera],
        [new LocalVideoTrack(new BrowserTrack('video', 'screen') as never, {}, false), ScreenShare],
        [new LocalAudioTrack(new BrowserTrack('audio', 'sound') as never, {}, false), ScreenShareAudio],
      ] as const) {
        track.source = source;
        track.restartTrack = async () => {};
        add(track);
      }
      for (const event of [RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.LocalTrackUnpublished]) {
        local.on(event as never, ((publication: unknown) => { room.emit(event, publication, local); }) as never);
      }
      return local as unknown as RoomParticipant;
    };
    try {
      const page = { mayPublish: true };
      const { session, room, devices } = await join({ isRecordingConsented: () => page.mayPublish });
      await settle();
      expect(devices()).toBe('mic camera share sound');
      await run({ room, page, camera, published, devices });
      await session.leave();
    } finally {
      Object.assign(globals, before);
      realClient.setLogLevel('info');
    }
  }

  it('publishes microphone and camera again without media, and no shared screen', async () => {
    await joinWithKit(async ({ room, page, camera, published, devices }) => {
      page.mayPublish = false;
      room.beginRestart();
      await settle();
      expect([devices(), camera.readyState]).toEqual(['nothing', 'ended']);
      await room.endRestart();
      await settle();
      expect(published.toSorted()).toEqual(['camera muted', 'microphone muted']);
      expect(devices()).toBe('nothing');
    });
  });

  it('publishes every track again with media after the reconnect when the page allows it', async () => {
    await joinWithKit(async ({ room, published }) => {
      room.beginRestart();
      await settle();
      await room.localParticipant.republishAllTracks();
      expect(published).toEqual([]);
      await room.endRestart();
      await settle();
      expect(published.toSorted()).toEqual([
        'camera with media', 'microphone with media', 'screen_share with media', 'screen_share_audio with media',
      ]);
    });
  });
});
