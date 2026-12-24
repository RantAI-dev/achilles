// The order in which the page announces its tracks: a second track of a kind is published after the
// first is confirmed by the server. Runs on fake timers, so the times are exact.
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { MEDIA_CONFIRM_CAP_MS, MEDIA_CONFIRM_POLL_MS, publishTracksInOrder } from '../publishOrder';

interface FakeTrack {
  name: string;
  kind: string;
  source: string;
  mediaStreamTrack: { id: string; readyState: string };
  sender?: unknown;
  isMuted: boolean;
  stop(): void;
}

function track(name: string, kind: 'video' | 'audio'): FakeTrack {
  const mediaStreamTrack = { id: `id-${name}`, readyState: 'live' };
  return { name, kind, source: name, mediaStreamTrack, isMuted: false, stop: () => { mediaStreamTrack.readyState = 'ended'; } };
}

/** A room whose publish call returns at once. The server lists a track only once it is confirmed. */
function createRoom() {
  const announced: string[] = [];
  const offer = { sdp: 'v=0' };
  let refuse: string | null = null;
  let mayPublish = (): boolean => true;
  const participant = {
    participantInfo: { tracks: [] as { sid: string; mid: string }[] },
    async publish(t: FakeTrack, options?: unknown): Promise<{ trackSid: string; options: unknown }> {
      announced.push(t.name);
      if (refuse === t.name) throw new Error('refused');
      t.sender = {};
      return { trackSid: `sid-${t.name}`, options };
    },
  };
  const room = {
    localParticipant: participant,
    engine: { pcManager: { publisher: { getLocalDescription: () => offer } } },
  };
  publishTracksInOrder(room, () => mayPublish());
  return {
    announced,
    offer,
    // A new list each time, as the client replaces it with every update.
    confirm: (name: string, mid = '4') => {
      participant.participantInfo = { tracks: [...participant.participantInfo.tracks, { sid: `sid-${name}`, mid }] };
    },
    refuse: (name: string) => { refuse = name; },
    answer: (question: () => boolean) => { mayPublish = question; },
    publish: (t: FakeTrack, options?: unknown) => participant.publish(t, options),
  };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
/** Advances in steps of the poll, so what follows each look can run. */
const pass = async (ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= MEDIA_CONFIRM_POLL_MS) {
    jest.advanceTimersByTime(Math.min(left, MEDIA_CONFIRM_POLL_MS));
    await settle();
  }
};

describe('the order of published tracks', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  for (const [kind, first, second] of [
    ['video', 'camera', 'screen'],
    ['audio', 'microphone', 'screen sound'],
  ] as const) {
    it(`publishes a second ${kind} after the first is confirmed`, async () => {
      const room = createRoom();
      await room.publish(track(first, kind));
      const later = room.publish(track(second, kind), { dtx: false });
      await pass(500);
      expect(room.announced).toEqual([first]);

      room.confirm(first);
      await pass(MEDIA_CONFIRM_POLL_MS);
      expect(room.announced).toEqual([first, second]);
      expect(await later).toEqual({ trackSid: `sid-${second}`, options: { dtx: false } });
    });
  }

  it('publishes the second track at the cap when no confirmation comes', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    void room.publish(track('screen', 'video'));
    await pass(MEDIA_CONFIRM_CAP_MS - MEDIA_CONFIRM_POLL_MS);
    expect(room.announced).toEqual(['camera']);
    await pass(MEDIA_CONFIRM_POLL_MS);
    expect(room.announced).toEqual(['camera', 'screen']);
  });

  it('counts the cap from the first announcement, so a later share does not wait', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    await pass(MEDIA_CONFIRM_CAP_MS);
    void room.publish(track('screen', 'video'));
    await settle();
    expect(room.announced).toEqual(['camera', 'screen']);
  });

  it('waits on while the server lists the first track without its media section', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    void room.publish(track('screen', 'video'));
    room.confirm('camera', '');
    await pass(200);
    expect(room.announced).toEqual(['camera']);
  });

  it('keeps the order when both start in the same moment', async () => {
    const room = createRoom();
    void room.publish(track('camera', 'video'));
    void room.publish(track('screen', 'video'));
    await pass(200);
    expect(room.announced).toEqual(['camera']);
    room.confirm('camera');
    await pass(MEDIA_CONFIRM_POLL_MS);
    expect(room.announced).toEqual(['camera', 'screen']);
  });

  it('does not hold a track of another kind', async () => {
    const room = createRoom();
    void room.publish(track('camera', 'video'));
    void room.publish(track('microphone', 'audio'));
    await settle();
    expect(room.announced).toEqual(['camera', 'microphone']);
  });

  it('does not wait when the offer names the first track by its announced id', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    room.offer.sdp = 'v=0\r\na=msid:stream id-camera\r\n';
    void room.publish(track('screen', 'video'));
    await settle();
    expect(room.announced).toEqual(['camera', 'screen']);
  });

  it('does not wait for a first track that was refused or taken back', async () => {
    const refused = createRoom();
    refused.refuse('camera');
    await refused.publish(track('camera', 'video')).catch(() => undefined);
    void refused.publish(track('screen', 'video'));
    await settle();
    expect(refused.announced).toEqual(['camera', 'screen']);

    const takenBack = createRoom();
    const camera = track('camera', 'video');
    await takenBack.publish(camera);
    camera.sender = undefined;
    void takenBack.publish(track('screen', 'video'));
    await settle();
    expect(takenBack.announced).toEqual(['camera', 'screen']);
  });

  it('publishes every later track when the look at the first one throws', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    Object.defineProperty(room.offer, 'sdp', { get: () => { throw new Error('no offer'); } });
    void room.publish(track('screen', 'video'));
    void room.publish(track('second screen', 'video'));
    await settle();
    expect(room.announced).toEqual(['camera', 'screen', 'second screen']);
  });

  it('does not announce a share that ended while it waited', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    const screen = track('screen', 'video');
    const share = room.publish(screen);
    await pass(100);
    screen.mediaStreamTrack.readyState = 'ended';
    room.confirm('camera');
    await pass(2 * MEDIA_CONFIRM_POLL_MS);
    expect(await share).toBe(undefined);
    expect(room.announced).toEqual(['camera']);
  });

  it('ends the wait and stops the capture when the track may no longer go out', async () => {
    const room = createRoom();
    await room.publish(track('camera', 'video'));
    const screen = track('screen', 'video');
    const share = room.publish(screen);
    await pass(100);
    room.answer(() => false);
    await pass(2 * MEDIA_CONFIRM_POLL_MS);
    expect(await share).toBe(undefined);
    expect(screen.mediaStreamTrack.readyState).toBe('ended');

    // The next one is not held by it, but still waits for the camera.
    room.answer(() => true);
    void room.publish(track('second screen', 'video'));
    await pass(200);
    expect(room.announced).toEqual(['camera']);
    room.confirm('camera');
    await pass(MEDIA_CONFIRM_POLL_MS);
    expect(room.announced).toEqual(['camera', 'second screen']);
  });

  it('asks for a track that has nothing to wait for too', async () => {
    const room = createRoom();
    room.answer(() => false);
    const camera = track('camera', 'video');
    void room.publish(camera);
    await settle();
    expect(room.announced).toEqual([]);
    expect(camera.mediaStreamTrack.readyState).toBe('ended');
  });

  it('does not announce a track when the question throws, and goes on with the next', async () => {
    const room = createRoom();
    room.answer(() => { throw new Error('no answer'); });
    const failure = room.publish(track('camera', 'video')).then(() => null, (error: unknown) => error);
    expect((await failure) instanceof Error).toBe(true);
    room.answer(() => true);
    void room.publish(track('screen', 'video'));
    await settle();
    expect(room.announced).toEqual(['screen']);
  });

  it('lets a muted track go out, also one whose capture has ended', async () => {
    const room = createRoom();
    await room.publish(track('screen', 'video'));
    room.confirm('screen');
    room.answer(() => false);
    const camera = { ...track('camera', 'video'), isMuted: true };
    camera.mediaStreamTrack.readyState = 'ended';
    void room.publish(camera);
    await settle();
    expect(room.announced).toEqual(['screen', 'camera']);
  });
});
