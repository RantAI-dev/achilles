// A room of the real client whose `publish` is a stand-in, for the tests of the order of tracks.
// `publish` is not in the client's public types: an update that moves it fails these tests.
import type { Room } from 'livekit-client';
import { publishTracksInOrder } from '../publishOrder';

class FakeStreamTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  muted = false;
  constructor(public id: string, public kind: string, private deviceId?: string) { super(); }
  getSettings() { return { deviceId: this.deviceId }; }
  getConstraints() { return {}; }
  async applyConstraints() {}
  stop() { this.readyState = 'ended'; }
}
class FakeStream {
  constructor(private tracks: FakeStreamTrack[] = []) {}
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter((track) => track.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter((track) => track.kind === 'video'); }
  addTrack(track: FakeStreamTrack) { this.tracks.push(track); }
}

/** A capture as the browser gives it, for a test that hands one to the client itself. */
export const rawTrack = (id: string, kind: 'audio' | 'video', deviceId?: string) =>
  new FakeStreamTrack(id, kind, deviceId) as unknown as MediaStreamTrack;

/** The browser's sender: it changes its track a moment after each call, in the order of the calls. */
class FakeSender {
  /** Every track it was given, with `null` for none. */
  readonly history: (string | null)[];
  /** How many more times the browser refuses to put a track on it. */
  refusals = 0;
  /** The browser also refuses to empty it. */
  isStuck = false;
  /** What the browser waits for before the next change. */
  until: Promise<void> | null = null;
  private last: Promise<void> = Promise.resolve();
  constructor(public track: { id: string } | null) { this.history = [track?.id ?? null]; }
  getParameters() { return { encodings: [] }; }
  async setParameters() {}
  replaceTrack(next: { id: string } | null): Promise<void> {
    this.last = this.last.catch(() => undefined).then(() => this.until).then(() => {
      if (next && this.refusals > 0) {
        this.refusals -= 1;
        throw new Error('InvalidModificationError');
      }
      if (!next && this.isStuck) throw new Error('InvalidStateError');
      this.track = next;
      this.history.push(next?.id ?? null);
    });
    return this.last;
  }
}

/** What the browser waits for before it opens a device again. */
export const opening: { until: Promise<void> | null } = { until: null };

type Asked = { deviceId?: { exact: string } };
let openings = 0;
const getUserMedia = async ({ audio, video }: { audio?: Asked; video?: Asked }) => {
  const id = `capture-${(openings += 1)}`;
  await opening.until;
  const track = new FakeStreamTrack(id, audio ? 'audio' : 'video', (audio || video)?.deviceId?.exact);
  return { getTracks: () => [track] };
};

/** Puts the browser's media classes and its call for a device in place, and returns the call that takes them away again. */
export function installFakeMediaClasses(): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const before = { MediaStream: globals.MediaStream, MediaStreamTrack: globals.MediaStreamTrack };
  const ownDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.assign(globals, { MediaStream: FakeStream, MediaStreamTrack: FakeStreamTrack });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  return () => {
    if (ownDevices) Object.defineProperty(navigator, 'mediaDevices', ownDevices);
    else delete (navigator as unknown as Record<string, unknown>).mediaDevices;
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  };
}

type SourceName = 'camera' | 'microphone' | 'screen_share' | 'screen_share_audio';

interface RealTrack {
  source: string;
  sender?: unknown;
  isMuted: boolean;
  mediaStreamTrack: { id: string; kind: string; readyState: string };
  mute(): Promise<unknown>;
  unmute(): Promise<unknown>;
}

interface RealParticipant {
  publish: unknown;
  emit(event: string, ...args: unknown[]): boolean;
  engine: { client: object };
  trackPublications: Map<string, unknown>;
  audioTrackPublications: Map<string, unknown>;
  videoTrackPublications: Map<string, unknown>;
  unpublishTrack: unknown;
  createTracks: unknown;
  requireVideoPublisher: unknown;
  updateInfo(info: unknown): void;
  publishTrack(track: unknown, options: unknown): Promise<unknown>;
  republishAllTracks(options?: unknown, restart?: boolean): Promise<void>;
  setCameraEnabled(on: boolean): Promise<unknown>;
  setMicrophoneEnabled(on: boolean): Promise<unknown>;
  setScreenShareEnabled(on: boolean): Promise<unknown>;
}

type AnswerMs = Partial<Record<SourceName, number>>;

/** `answerMs` is how long the server takes to answer the announcement of a source. */
export async function createPublishingClient(mayPublish: () => boolean = () => true, answerMs: AnswerMs = {}) {
  const lk = await import('livekit-client');
  lk.setLogLevel('silent');
  const room = new lk.Room();
  const client = standInForServer(lk, room, answerMs);
  publishTracksInOrder(room, mayPublish);
  return client;
}

/** A room of the real client that has joined without a server. `onRoom` gets each new one with its stand-ins. */
export function joinedRoom(lk: typeof import('livekit-client'), onRoom: (room: Room, client: ReturnType<typeof standInForServer>) => void) {
  return class extends lk.Room {
    constructor(options?: object) {
      super(options);
      const done = async () => undefined;
      Object.assign(this, { connect: done, disconnect: done, state: lk.ConnectionState.Connected });
      Object.assign(this.localParticipant, { publishData: done });
      // As in the client's CoreRoom.ts, 1526 and 2809, which it sets up while it connects.
      const unpublished = lk.RoomEvent.LocalTrackUnpublished;
      this.localParticipant.on(unpublished, (publication) => { this.emit(unpublished, publication, this.localParticipant); });
      onRoom(this, standInForServer(lk, this));
    }
  };
}

/** Puts the stand-ins into a room of the real client. The room's own order of tracks comes on top of them. */
export function standInForServer(lk: typeof import('livekit-client'), room: Room, answerMs: AnswerMs = {}) {
  const participant = room.localParticipant as unknown as RealParticipant;
  const announced: string[] = [];
  const captured: RealTrack[] = [];
  const carried: string[] = [];
  const measuring = new Map<string, Promise<void>>();
  const confirming = new Map<string, Promise<void>>();
  const unpublishing = new Map<string, Promise<void>>();
  const senders = new Map<string, FakeSender>();
  const everySender: FakeSender[] = [];
  const freed: { kind: string; sender: FakeSender }[] = [];
  const browser = { reusesSenders: false };

  const ofKind = (track: RealTrack) =>
    track.source === 'camera' || track.source === 'screen_share' ? participant.videoTrackPublications : participant.audioTrackPublications;

  if (typeof participant.publish !== 'function') throw new Error('the client has no publish call any more');
  participant.publish = async (track: RealTrack) => {
    await measuring.get(track.source);
    announced.push(track.source);
    const last = browser.reusesSenders ? freed.findIndex(({ kind }) => kind === track.mediaStreamTrack.kind) : -1;
    const sender = last < 0 ? new FakeSender(track.mediaStreamTrack) : freed.splice(last, 1)[0].sender;
    // A change from before, that is still under way, ends after this.
    sender.track = track.mediaStreamTrack;
    senders.set(track.source, sender);
    if (last < 0) everySender.push(sender);
    // As in the client's LocalParticipant.ts, 967 to 971: the track has its sender before anyone hears of it.
    track.sender = sender;
    participant.emit('localSenderCreated', sender, track);
    await new Promise((resolve) => setTimeout(resolve, answerMs[track.source as SourceName] ?? 0));
    await confirming.get(track.source);
    if (sender.track && !track.isMuted) carried.push(track.source);
    const publication = {
      track, source: track.source, trackSid: track.source, options: {}, audioTrack: track, videoTrack: track,
      get isMuted() { return track.isMuted; },
      mute: () => track.mute(),
      unmute: () => track.unmute(),
    };
    participant.trackPublications.set(track.source, publication);
    ofKind(track).set(track.source, publication);
    participant.emit('localTrackPublished', publication);
    return publication;
  };
  participant.unpublishTrack = async (track: RealTrack, stop = true) => {
    await unpublishing.get(track.source);
    // The browser takes the track off a removed sender by itself.
    if (track.sender) {
      const sender = track.sender as FakeSender;
      sender.track = null;
      freed.push({ kind: track.mediaStreamTrack.kind, sender });
    }
    track.sender = undefined;
    if (stop) track.mediaStreamTrack.readyState = 'ended';
    const publication = participant.trackPublications.get(track.source) as { track: RealTrack } | undefined;
    if (publication?.track !== track) return;
    participant.trackPublications.delete(track.source);
    ofKind(track).delete(track.source);
    participant.emit('localTrackUnpublished', publication);
  };

  /** `isOwn` as for a device that the client opened itself: a camera stops while it is off, and is captured anew. */
  const capture = (source: SourceName, isOwn = false): RealTrack => {
    const video = source === 'camera' || source === 'screen_share';
    const raw = new FakeStreamTrack(`${source}-${captured.length}`, video ? 'video' : 'audio') as unknown as MediaStreamTrack;
    const track = (video ? new lk.LocalVideoTrack(raw, {}, !isOwn) : new lk.LocalAudioTrack(raw, {}, !isOwn)) as unknown as RealTrack;
    track.source = source;
    captured.push(track);
    return track;
  };
  participant.createTracks = async (options: { video?: unknown }) => [capture(options.video ? 'camera' : 'microphone', true)];
  participant.requireVideoPublisher = () => ({ createScreenTracks: async () => [capture('screen_share'), capture('screen_share_audio')] });

  Object.defineProperty(participant.engine.client, 'currentState', { value: 1 }); // connected

  return {
    participant,
    announced,
    /** The sources that sent something once the server had answered. */
    carried,
    /** What the client waits for before it announces a source, as it does for the first picture of a share. */
    measuring,
    /** What the server waits for before it confirms a source. */
    confirming,
    /** What taking a source back waits for. */
    unpublishing,
    captured,
    capture,
    /** `reusesSenders`: a track gets a sender of its kind that another one has left, and not a new one each time. */
    browser,
    /** Also those that no track uses any more. */
    everySender,
    /** The newest sender of a source. */
    sender: (source: SourceName) => senders.get(source)!,
    publish: (source: SourceName) => participant.publishTrack(capture(source), { source }),
    /** The server's update of this person, through the client's own handling of it. */
    serverLists: (...sids: string[]) => {
      const tracks = sids.map((sid) => ({ sid, mid: '4', muted: false }));
      participant.updateInfo({ sid: 'PA_1', identity: 'me', version: 1, attributes: {}, tracks });
    },
  };
}
