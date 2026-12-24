// publishOrder.ts hangs on the client's own `publish`, which is not in its public types. This runs
// the real client up to that call, so an update of the client that moves it fails here.
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { publishTracksInOrder } from '../publishOrder';

class FakeStreamTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  muted = false;
  constructor(public id: string, public kind = 'video') { super(); }
  getSettings() { return {}; }
  getConstraints() { return {}; }
  stop() {}
}
class FakeStream {
  constructor(private tracks: FakeStreamTrack[] = []) {}
  getTracks() { return this.tracks; }
}

const globals = globalThis as unknown as Record<string, unknown>;
const before = { MediaStream: globals.MediaStream, MediaStreamTrack: globals.MediaStreamTrack };
beforeAll(() => { Object.assign(globals, { MediaStream: FakeStream, MediaStreamTrack: FakeStreamTrack }); });
afterAll(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete globals[name];
    else globals[name] = value;
  }
});

it('holds the second video of the real client, also when a new connection publishes both again', async () => {
  const lk = await import('livekit-client');
  const room = new lk.Room();
  const announced: string[] = [];
  const participant = room.localParticipant as unknown as {
    publish: unknown;
    participantInfo: unknown;
    engine: { client: object };
    publishTrack(track: unknown, options: unknown): Promise<unknown>;
    republishAllTracks(options?: unknown, restart?: boolean): Promise<void>;
    trackPublications: Map<string, unknown>;
    unpublishTrack: unknown;
  };
  expect(typeof participant.publish).toBe('function');
  participant.publish = async (track: { source: string; sender?: unknown }) => {
    announced.push(track.source);
    track.sender = {
      getParameters: () => ({ encodings: [] }),
      setParameters: async () => undefined,
      replaceTrack: async () => undefined,
    };
    const publication = { track, trackSid: track.source, options: {} };
    participant.trackPublications.set(track.source, publication);
    return publication;
  };
  participant.unpublishTrack = async (track: { source: string; sender?: unknown }) => {
    track.sender = undefined;
    participant.trackPublications.delete(track.source);
  };
  publishTracksInOrder(room);
  Object.defineProperty(participant.engine.client, 'currentState', { value: 1 }); // connected

  // The server's update of this person, through the client's own handling of it.
  const serverLists = (...sids: string[]): void => {
    const info = { sid: 'PA_1', identity: 'me', version: 1, attributes: {}, tracks: sids.map((sid) => ({ sid, mid: '4', muted: false })) };
    (room.localParticipant as unknown as { updateInfo(info: unknown): void }).updateInfo(info);
  };

  const video = (id: string) => new lk.LocalVideoTrack(new FakeStreamTrack(id) as unknown as MediaStreamTrack);
  const camera = participant.publishTrack(video('one'), { source: lk.Track.Source.Camera });
  const screen = participant.publishTrack(video('two'), { source: lk.Track.Source.ScreenShare });
  await camera;
  await Bun.sleep(120);
  expect(announced).toEqual(['camera']);
  serverLists('camera');
  await screen;
  expect(announced).toEqual(['camera', 'screen_share']);

  announced.length = 0;
  serverLists();
  const again = participant.republishAllTracks(undefined, false);
  await Bun.sleep(120);
  expect(announced).toEqual(['camera']);
  serverLists('camera');
  await again;
  expect(announced).toEqual(['camera', 'screen_share']);
});
