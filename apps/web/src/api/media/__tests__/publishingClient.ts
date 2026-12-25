// A room of the real client whose `publish` is a stand-in, for the tests of the order of tracks.
// `publish` is not in the client's public types: an update that moves it fails these tests.
import type { Room } from 'livekit-client';
import { publishTracksInOrder } from '../publishOrder';

class FakeStreamTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  muted = false;
  constructor(public id: string, public kind: string) { super(); }
  getSettings() { return {}; }
  getConstraints() { return {}; }
  stop() { this.readyState = 'ended'; }
}
class FakeStream {
  constructor(private tracks: FakeStreamTrack[] = []) {}
  getTracks() { return this.tracks; }
}

/** Puts the browser's media classes in place, and returns the call that takes them away again. */
export function installFakeMediaClasses(): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const before = { MediaStream: globals.MediaStream, MediaStreamTrack: globals.MediaStreamTrack };
  Object.assign(globals, { MediaStream: FakeStream, MediaStreamTrack: FakeStreamTrack });
  return () => {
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
  mediaStreamTrack: { readyState: string };
  mute(): Promise<unknown>;
  unmute(): Promise<unknown>;
}

interface RealParticipant {
  publish: unknown;
  emit(event: string, ...args: unknown[]): boolean;
  engine: { client: object };
  trackPublications: Map<string, unknown>;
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

/** Puts the stand-ins into a room of the real client. The room's own order of tracks comes on top of them. */
export function standInForServer(lk: typeof import('livekit-client'), room: Room, answerMs: AnswerMs = {}) {
  const participant = room.localParticipant as unknown as RealParticipant;
  const announced: string[] = [];
  const captured: RealTrack[] = [];
  const carried: string[] = [];
  const measuring = new Map<string, Promise<void>>();

  if (typeof participant.publish !== 'function') throw new Error('the client has no publish call any more');
  participant.publish = async (track: RealTrack) => {
    await measuring.get(track.source);
    announced.push(track.source);
    const sender = {
      track: track.mediaStreamTrack as object | null,
      getParameters: () => ({ encodings: [] }),
      setParameters: async () => undefined,
      replaceTrack: async (next: object | null) => { sender.track = next; },
    };
    participant.emit('localSenderCreated', sender, track);
    await new Promise((resolve) => setTimeout(resolve, answerMs[track.source as SourceName] ?? 0));
    track.sender = sender;
    if (sender.track && !track.isMuted) carried.push(track.source);
    const publication = {
      track, source: track.source, trackSid: track.source, options: {},
      get isMuted() { return track.isMuted; },
      mute: () => track.mute(),
      unmute: () => track.unmute(),
    };
    participant.trackPublications.set(track.source, publication);
    return publication;
  };
  participant.unpublishTrack = async (track: RealTrack, stop = true) => {
    track.sender = undefined;
    if (stop) track.mediaStreamTrack.readyState = 'ended';
    participant.trackPublications.delete(track.source);
  };

  const capture = (source: SourceName): RealTrack => {
    const video = source === 'camera' || source === 'screen_share';
    const raw = new FakeStreamTrack(`${source}-${captured.length}`, video ? 'video' : 'audio') as unknown as MediaStreamTrack;
    const track = (video ? new lk.LocalVideoTrack(raw) : new lk.LocalAudioTrack(raw)) as unknown as RealTrack;
    track.source = source;
    captured.push(track);
    return track;
  };
  participant.createTracks = async (options: { video?: unknown }) => [capture(options.video ? 'camera' : 'microphone')];
  participant.requireVideoPublisher = () => ({ createScreenTracks: async () => [capture('screen_share'), capture('screen_share_audio')] });

  Object.defineProperty(participant.engine.client, 'currentState', { value: 1 }); // connected

  return {
    participant,
    announced,
    /** The sources that sent something once the server had answered. */
    carried,
    /** What the client waits for before it announces a source, as it does for the first picture of a share. */
    measuring,
    captured,
    capture,
    publish: (source: SourceName) => participant.publishTrack(capture(source), { source }),
    /** The server's update of this person, through the client's own handling of it. */
    serverLists: (...sids: string[]) => {
      const tracks = sids.map((sid) => ({ sid, mid: '4', muted: false }));
      participant.updateInfo({ sid: 'PA_1', identity: 'me', version: 1, attributes: {}, tracks });
    },
  };
}
