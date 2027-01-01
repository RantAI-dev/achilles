// What the local tracks send can be stopped and started again without turning a device off.
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { createSendingPause } from '../sendingPause';
import { installFakeMediaClasses, joinedRoom, rawTrack, type standInForServer, opening } from './publishingClient';

const EVENTS = { published: 'localTrackPublished', resumed: 'upstreamResumed' };

/** A local track as the client keeps it: paused or not, and it says when it sends again. */
class Track {
  isUpstreamPaused = false;
  /** Without a sender the client can neither pause nor start a track, and leaves its flag as it is. */
  hasSender = true;
  fails = false;
  timesStarted = 0;
  private listeners = new Set<() => void>();
  constructor(readonly name: string) {}
  async pauseUpstream() {
    if (this.fails) throw new Error('not supported');
    if (this.hasSender) this.isUpstreamPaused = true;
  }
  async resumeUpstream() {
    this.timesStarted += 1;
    if (!this.isUpstreamPaused || !this.hasSender) return;
    this.isUpstreamPaused = false;
    for (const listener of [...this.listeners]) listener();
  }
  on(event: string, listener: () => void) { if (event === EVENTS.resumed) this.listeners.add(listener); return this; }
  off(event: string, listener: () => void) { if (event === EVENTS.resumed) this.listeners.delete(listener); return this; }
}

function room(...names: string[]) {
  const tracks = names.map((name) => new Track(name));
  const handlers: (() => void)[] = [];
  const fake = {
    // One publication has no track yet, as while a device is being started.
    localParticipant: { trackPublications: { values: () => [...tracks.map((track) => ({ track })), { track: undefined }] } },
    on(event: string, handler: () => void) { if (event === EVENTS.published) handlers.push(handler); return fake; },
  };
  const sending = () => tracks.filter((track) => !track.isUpstreamPaused).map((track) => track.name).join(' ') || 'nothing';
  const publish = (name: string) => {
    const track = new Track(name);
    tracks.push(track);
    for (const handler of handlers) handler();
    return track;
  };
  /** A track that left its connection is published on the next one. */
  const publishAgain = (track: Track) => {
    track.hasSender = true;
    for (const handler of handlers) handler();
  };
  const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
  /** The track leaves its connection for good, as a share that has ended. */
  const unpublish = (track: Track) => {
    track.hasSender = false;
    tracks.splice(tracks.indexOf(track), 1);
  };
  const made = createSendingPause(fake, EVENTS);
  const pause: (hold: object) => Promise<void> = made.pauseSending;
  const resume: (hold: object) => Promise<void> = made.resumeSending;
  const own = {};
  return { pauseSending: (hold: object = own) => pause(hold), resumeSending: (hold: object = own) => resume(hold), unpublish, tracks, sending, publish, publishAgain, settle };
}

describe('a pause of what this person sends', () => {
  it('stops every local track at once and starts each again', async () => {
    const r = room('mic', 'camera', 'share', 'share sound');
    await r.pauseSending();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    expect(r.sending()).toBe('mic camera share share sound');
  });

  it('stops a track again that the client started again by itself', async () => {
    const r = room('mic', 'camera');
    await r.pauseSending();
    // As when a device comes back, or its track is replaced.
    await r.tracks[1]!.resumeUpstream();
    await r.settle();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    await r.tracks[1]!.pauseUpstream();
    await r.tracks[1]!.resumeUpstream();
    await r.settle();
    expect(r.sending()).toBe('mic camera');
  });

  it('stops a track that is published while it lasts, and none after it', async () => {
    const r = room('mic');
    r.publish('share');
    await r.settle();
    expect(r.sending()).toBe('mic share');
    await r.pauseSending();
    r.publish('camera');
    await r.settle();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    r.publish('share sound');
    await r.settle();
    expect(r.sending()).toBe('mic share camera share sound');
  });

  it('stops the others when one track cannot be stopped, and starts all again', async () => {
    const r = room('mic', 'camera', 'share');
    r.tracks[1]!.fails = true;
    await r.pauseSending();
    expect(r.sending()).toBe('camera');
    r.tracks[1]!.fails = false;
    await r.resumeSending();
    expect(r.sending()).toBe('mic camera share');
  });

  it('ends for a track that was stopped right before, in the order of the calls', async () => {
    const r = room('mic', 'camera');
    const pausing = r.pauseSending();
    const resuming = r.resumeSending();
    await Promise.all([pausing, resuming]);
    await r.settle();
    expect(r.sending()).toBe('mic camera');
  });

  it('can be ended twice, and without having begun', async () => {
    const r = room('mic');
    await r.resumeSending();
    await r.pauseSending();
    await r.resumeSending();
    await r.resumeSending();
    expect(r.sending()).toBe('mic');
  });

  it('starts a track once it is published again, when it was on no connection as the pause ended', async () => {
    const r = room('mic', 'camera');
    const camera = r.tracks[1]!;
    await r.pauseSending();
    camera.hasSender = false;
    await r.resumeSending();
    expect(r.sending()).toBe('mic');
    r.publishAgain(camera);
    await r.settle();
    expect(r.sending()).toBe('mic camera');
    // The next pause stops it like every other track.
    await r.pauseSending();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending();
    expect(r.sending()).toBe('mic camera');
  });

  it('goes on until the last of two holds has ended, however often the first one ends', async () => {
    const r = room('mic', 'camera');
    const [first, second] = [{}, {}];
    await r.pauseSending(first);
    await r.pauseSending(second);
    await r.resumeSending(first);
    await r.resumeSending(first);
    await r.settle();
    expect(r.sending()).toBe('nothing');
    await r.resumeSending(second);
    expect(r.sending()).toBe('mic camera');
  });

  it('is not ended by a hold that ends again after another one has begun', async () => {
    const r = room('mic');
    const [first, second] = [{}, {}];
    await r.pauseSending(first);
    await r.resumeSending(first);
    await r.pauseSending(second);
    await r.resumeSending(first);
    await r.settle();
    expect(r.sending()).toBe('nothing');
  });

  it('leaves a track paused that the client has paused by itself', async () => {
    const r = room('mic', 'camera');
    await r.pauseSending();
    await r.resumeSending();
    // As when a device has given nothing for a while.
    await r.tracks[0]!.pauseUpstream();
    r.publish('share');
    await r.settle();
    expect(r.sending()).toBe('camera share');
  });

  it('leaves a track alone that has left its connection for good', async () => {
    const r = room('mic', 'share');
    const share = r.tracks[1]!;
    await r.pauseSending();
    r.unpublish(share);
    await r.resumeSending();
    const { timesStarted } = share;
    r.publish('camera');
    r.publish('share sound');
    await r.settle();
    expect([share.timesStarted - timesStarted, r.sending()]).toEqual([0, 'mic camera share sound']);
  });
});

// From here on the room, its tracks and what they do with a sender are the real client's. `publish`, the browser's
// captures and its senders are stand-ins (publishingClient.ts).
const realClient = { ...(await import('livekit-client')) };
realClient.setLogLevel('silent');

let client: ReturnType<typeof standInForServer>;
let clientRoom: InstanceType<typeof realClient.Room>;
const JoinedRoom = joinedRoom(realClient, (joined, standIns) => { clientRoom = joined; client = standIns; });
mock.module('livekit-client', () => ({ ...realClient, Room: JoinedRoom }));

const { createLiveKitAdapter } = await import('../livekitSession');
const { disableLocalSessionTracks, restoreSessionTracks } = await import('../../../modules/meetings/state/consentSessionTracks');

const globals = globalThis as unknown as Record<string, unknown>;
let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => {
  removeFakes();
  mock.module('livekit-client', () => realClient);
});

type Source = 'camera' | 'microphone' | 'screen_share' | 'screen_share_audio';
const SHARE = ['screen_share', 'screen_share_audio'] as const;

/** The parts of the client's own track that the tests use as the client does. */
interface ClientTrack {
  mediaStreamTrack: MediaStreamTrack;
  restartTrack(): Promise<void>;
  replaceTrack(track: MediaStreamTrack): Promise<unknown>;
  setProcessor(processor: object): Promise<void>;
  stopProcessor(): Promise<void>;
}

const settle = () => Bun.sleep(5);

/** What the page answers to the question before a track goes out. */
let mayPublish = true;
/** What `pause` and `resume` of the session joined last hold. */
let hold: object = {};

/** In the room with microphone and camera on. */
async function join() {
  mayPublish = true;
  const session = await createLiveKitAdapter().connect({
    serverUrl: 'wss://media.test', token: 'token', identity: 'alex-morgan', userId: 'user-1', meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
    micOn: true, cameraOn: true, suppressAutoPublishIfRecording: true, isRecordingConsented: () => mayPublish,
  });
  client.serverLists('camera', 'microphone');
  const pause: (hold: object) => Promise<void> = session.pauseSending!;
  const resume: (hold: object) => Promise<void> = session.resumeSending!;
  hold = {};
  return { session, pause: () => pause(hold), resume: async () => { await resume(hold); await settle(); } };
}

const track = (source: Source) => client.captured.findLast((each) => each.source === source) as unknown as ClientTrack;
const carries = (source: Source) => client.sender(source).track?.id ?? null;

/** Everything the sender of a source was given from the pause on. */
function sincePause(source: Source): () => (string | null)[] {
  const from = client.sender(source).history.length;
  return () => client.sender(source).history.slice(from);
}

/** Pauses, lets `change` happen, and expects no track on the wire for all of that time. The change is there afterwards. */
async function expectNothingDuring(source: Source, change: (session: Awaited<ReturnType<typeof join>>['session']) => unknown) {
  const { session, pause, resume } = await join();
  const given = sincePause(source);
  await pause();
  await change(session);
  await settle();
  expect([carries(source), given().filter((id) => id !== null)]).toEqual([null, []]);
  const wanted = track(source).mediaStreamTrack.id;
  await resume();
  expect(carries(source)).toBe(wanted);
  await session.leave();
  return wanted;
}

describe('while sending waits, the sender stays empty', () => {
  it('when the person picks another microphone in the device menu', async () => {
    const wanted = await expectNothingDuring('microphone', (session) => session.switchDevice!('audioinput', 'mic-2'));
    expect(wanted).toStartWith('capture-');
  });

  it('when the person picks another camera in the device menu', async () => {
    const wanted = await expectNothingDuring('camera', (session) => session.switchDevice!('videoinput', 'camera-2'));
    expect(wanted).toStartWith('capture-');
  });

  it('when the client captures the device again', async () => {
    const wanted = await expectNothingDuring('microphone', () => track('microphone').restartTrack());
    expect(wanted).toStartWith('capture-');
  });

  it('when the client is given another capture', async () => {
    const wanted = await expectNothingDuring('camera', () => track('camera').replaceTrack(rawTrack('window', 'video')));
    expect(wanted).toBe('window');
  });

  it('when the browser says that the device gives sound again', async () => {
    await expectNothingDuring('microphone', () => track('microphone').mediaStreamTrack.dispatchEvent(new Event('unmute')));
  });

  describe('and the client puts a processor on the track', () => {
    const page = { document: globals.document, HTMLVideoElement: globals.HTMLVideoElement };
    beforeAll(() => {
      Object.assign(globals, { document: { createElement: () => ({ play: async () => undefined }) }, HTMLVideoElement: class {} });
    });
    afterAll(() => { Object.assign(globals, page); });
    const processor = () => ({
      processedTrack: rawTrack('blurred', 'video'), init: async () => undefined, restart: async () => undefined, destroy: async () => undefined,
    });

    it('that stays on', async () => {
      expect(await expectNothingDuring('camera', () => track('camera').setProcessor(processor()))).toBe('blurred');
    });

    it('that it takes off again', async () => {
      const wanted = await expectNothingDuring('camera', async () => {
        await track('camera').setProcessor(processor());
        await track('camera').stopProcessor();
      });
      expect(wanted).toBe('camera-1');
    });
  });
});

describe('a session that is leaving', () => {
  it('sends nothing again, also when a wait ends meanwhile', async () => {
    const { session, pause, resume } = await join();
    await pause();
    const given = sincePause('microphone');
    const leaving = session.leave();
    await resume();
    expect([carries('microphone'), carries('camera'), given().filter((id) => id !== null)]).toEqual([null, null, []]);
    await leaving;
  });

  it('sends nothing from the press on, also when a wait begins and ends after it', async () => {
    const { session, pause, resume } = await join();
    const leaving = session.leave();
    await settle();
    expect([carries('microphone'), carries('camera')]).toEqual([null, null]);
    await pause();
    await resume();
    expect([carries('microphone'), carries('camera')]).toEqual([null, null]);
    await leaving;
  });
});

describe('a track that is on its way when sending begins to wait', () => {
  /** The client has made the sender of the share, and the server has not confirmed the track yet. */
  async function shareOnItsWay() {
    const joined = await join();
    const confirmed = Promise.withResolvers<void>();
    for (const source of SHARE) client.confirming.set(source, confirmed.promise);
    const sharing = joined.session.setScreenShare(true);
    while (!SHARE.every((source) => client.announced.includes(source))) await Bun.sleep(1);
    expect(SHARE.map(carries)).toEqual(SHARE.map((source) => track(source).mediaStreamTrack.id));
    return { ...joined, given: sincePause('screen_share'), confirm: async () => { confirmed.resolve(); await sharing; await settle(); } };
  }

  it('leaves its sender at once, and goes out when sending goes on', async () => {
    const { session, pause, resume, given, confirm } = await shareOnItsWay();
    await pause();
    await settle();
    expect(carries('screen_share')).toBe(null);
    await confirm();
    expect([carries('screen_share'), given().filter((id) => id !== null)]).toEqual([null, []]);
    await resume();
    expect(carries('screen_share')).toBe(track('screen_share').mediaStreamTrack.id);
    await session.leave();
  });

  it('stays off a sender that it has left by the time sending goes on', async () => {
    const { session, pause, resume, confirm } = await shareOnItsWay();
    await pause();
    await confirm();
    const left = client.sender('screen_share');
    await session.setScreenShare(false);
    await resume();
    expect(left.track === null).toBe(true);
    await session.leave();
  });
});

describe('a share that may not go out by the time the server confirms it', () => {
  for (const order of ['before', 'after'] as const) it(`never gets its senders back when sending goes on ${order} that`, async () => {
    const { session, pause, resume } = await join();
    const confirmed = Promise.withResolvers<void>();
    for (const source of SHARE) client.confirming.set(source, confirmed.promise);
    const sharing = session.setScreenShare(true);
    while (!SHARE.every((source) => client.announced.includes(source))) await Bun.sleep(1);
    const given = SHARE.map(sincePause);
    const captures = SHARE.map(track);
    await pause();
    mayPublish = false;
    if (order === 'before') await resume();
    confirmed.resolve();
    await sharing;
    await settle();
    if (order === 'after') await resume();
    expect(given.flatMap((since) => since()).filter((id) => id !== null)).toEqual([]);
    expect(captures.map(({ mediaStreamTrack }) => mediaStreamTrack.readyState)).toEqual(['ended', 'ended']);
    expect([...client.participant.trackPublications.keys()].toSorted()).toEqual(['camera', 'microphone']);
    await session.leave();
  });
});

type Joined = Awaited<ReturnType<typeof join>>['session'];
const local = (session: Joined) => {
  const { micOn, cameraOn, screenSharing, screenShareAudioOn } = session.getSnapshot().participants.find((p) => p.isLocal)!;
  return [micOn, cameraOn, screenSharing, screenShareAudioOn];
};
const live = (sources: readonly Source[]) => sources.map(track).filter(({ mediaStreamTrack }) => mediaStreamTrack.readyState === 'live').length;

describe('devices that are turned off for a notice', () => {
  const ALL = ['microphone', 'camera', ...SHARE] as const;

  it('get no track back on their senders when a wait ends in the same step', async () => {
    const { session, pause, resume } = await join();
    await session.setScreenShare(true);
    await pause();
    const given = ALL.map(sincePause);
    const senders = ALL.map((source) => client.sender(source));
    const isGone = Promise.withResolvers<void>();
    for (const source of SHARE) client.unpublishing.set(source, isGone.promise);
    mayPublish = false;
    const off = disableLocalSessionTracks(session, { every: true });
    await resume();
    expect([given.flatMap((since) => since()).filter((id) => id !== null), senders.map((sender) => sender.track)]).toEqual([[], [null, null, null, null]]);
    isGone.resolve();
    await off;
    expect(local(session)).toEqual([false, false, false, false]);
    // Turned on again, both go out.
    mayPublish = true;
    await restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true);
    await settle();
    expect([carries('microphone'), carries('camera')]).toEqual([track('microphone').mediaStreamTrack.id, track('camera').mediaStreamTrack.id]);
    await session.leave();
  });

  it('leave their senders at once, a share with its sound, while the client is still turning them off', async () => {
    const { session } = await join();
    await session.setScreenShare(true);
    const senders = ALL.map((source) => client.sender(source));
    expect(ALL.map(carries)).not.toContain(null);
    const isGone = Promise.withResolvers<void>();
    for (const source of SHARE) client.unpublishing.set(source, isGone.promise);
    mayPublish = false;
    const off = disableLocalSessionTracks(session, { every: true });
    await settle();
    expect(senders.map((sender) => sender.track)).toEqual([null, null, null, null]);
    isGone.resolve();
    await off;
    // With Stay both get the capture back that they have by then, on the senders that they had.
    mayPublish = true;
    await restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true);
    await settle();
    expect([carries('microphone'), carries('camera')]).toEqual([track('microphone').mediaStreamTrack.id, track('camera').mediaStreamTrack.id]);
    expect([client.sender('microphone'), client.sender('camera')]).toEqual(senders.slice(0, 2));
    await session.leave();
  });

  it('read as off when a share could not be turned off, and the next share goes out', async () => {
    const { session } = await join();
    await session.setScreenShare(true);
    const fails = Promise.reject(new Error('not turned off'));
    fails.catch(() => undefined);
    for (const source of SHARE) client.unpublishing.set(source, fails);
    await disableLocalSessionTracks(session, { every: true });
    expect([SHARE.map(carries), local(session)]).toEqual([[null, null], [false, false, false, false]]);
    // Its capture has ended, and while it stays published no other share starts.
    const last = SHARE.map((source) => track(source).mediaStreamTrack);
    const senders = SHARE.map((source) => client.sender(source));
    const given = senders.map((sender) => sender.history.length);
    expect(last.map(({ readyState }) => readyState)).toEqual(['ended', 'ended']);
    expect(await session.setScreenShare(true).then(() => 'on', () => 'failed')).toBe('failed');
    expect([SHARE.map(carries), local(session)]).toEqual([[null, null], [false, false, false, false]]);
    client.unpublishing.clear();
    // The person closes the window of the browser without a choice.
    const { requireVideoPublisher } = client.participant;
    client.participant.requireVideoPublisher = () => ({ createScreenTracks: () => Promise.reject(new Error('NotAllowedError')) });
    expect(await session.setScreenShare(true).then(() => 'on', () => 'failed')).toBe('failed');
    await settle();
    expect([SHARE.map(carries), local(session)]).toEqual([[null, null], [false, false, false, false]]);
    client.participant.requireVideoPublisher = requireVideoPublisher;
    await session.setScreenShare(true);
    await settle();
    const now = SHARE.map((source) => track(source).mediaStreamTrack);
    expect([SHARE.map(carries), local(session)]).toEqual([now.map(({ id }) => id), [false, false, true, true]]);
    expect(now.some(({ id }) => last.some((before) => before.id === id))).toBe(false);
    expect(senders.flatMap((sender, index) => sender.history.slice(given[index])).filter((id) => id !== null)).toEqual([]);
    await session.leave();
  });

  it('captures a camera anew whose capture had ended before the client failed to turn it off', async () => {
    const { session } = await join();
    const camera = client.captured.findLast(({ source }) => source === 'camera')!;
    const [before, sender] = [track('camera').mediaStreamTrack, client.sender('camera')];
    camera.mute = async () => { before.stop(); throw new Error('not turned off'); };
    await disableLocalSessionTracks(session, { every: true });
    expect([carries('camera'), local(session)[1]]).toEqual([null, false]);
    const given = sender.history.length;
    await restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true);
    await settle();
    const now = track('camera').mediaStreamTrack;
    expect([carries('camera'), now.readyState, local(session)[1]]).toEqual([now.id, 'live', true]);
    expect(now.id).not.toBe(before.id);
    expect(sender.history.slice(given)).not.toContain(before.id);
    await session.leave();
  });

  it('capture a camera anew whose capture has ended on a sender that the browser does not empty', async () => {
    const { session } = await join();
    const camera = client.captured.findLast(({ source }) => source === 'camera')!;
    const [before, sender] = [track('camera').mediaStreamTrack, client.sender('camera')];
    sender.isStuck = true;
    camera.mute = async () => { before.stop(); throw new Error('not turned off'); };
    await disableLocalSessionTracks(session, { every: true });
    await settle();
    expect([sender.track?.id, before.readyState]).toEqual([before.id, 'ended']);
    await restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true);
    await settle();
    const now = track('camera').mediaStreamTrack;
    expect([carries('camera'), now.readyState, now.id === before.id, local(session)[1]]).toEqual([now.id, 'live', false, true]);
    await session.leave();
  });

  it('come back without the one whose sender the browser never changes, which fails until it has a new one', async () => {
    const { session } = await join();
    const sender = client.sender('camera');
    const answer = Promise.withResolvers<void>();
    sender.until = answer.promise;
    await disableLocalSessionTracks(session, { every: true });
    const { createTracks } = client.participant;
    client.participant.createTracks = () => Promise.reject(new Error('NotReadableError'));
    let notBack: object | null = null;
    await restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true, (failed) => { notBack = failed; });
    await settle();
    expect([notBack as unknown, local(session).slice(0, 2)]).toEqual([{ mic: false, camera: true, screenShare: false }, [true, false]]);
    expect(carries('microphone')).toBe(track('microphone').mediaStreamTrack.id);
    client.participant.createTracks = createTracks;
    await session.setCamera(true);
    await settle();
    const now = track('camera').mediaStreamTrack.id;
    expect([client.sender('camera') === sender, carries('camera'), local(session)[1]]).toEqual([false, now, true]);
    answer.resolve();
    await settle();
    expect([sender.track, carries('camera')]).toEqual([null, now]);
    await session.leave();
  }, 15_000);

  for (const [index, source, isLeftOn] of [[0, 'microphone', false], [1, 'camera', false], [1, 'camera', true]] as const) {
    it(`go out on a new sender when the browser empties the last one late and refuses its track (${source}${isLeftOn ? ' that the client left on' : ''})`, async () => {
      const { session } = await join();
      if (isLeftOn) client.captured.findLast((each) => each.source === source)!.mute = () => Promise.reject(new Error('not turned off'));
      const sender = client.sender(source);
      const answer = Promise.withResolvers<void>();
      sender.until = answer.promise;
      await disableLocalSessionTracks(session, { every: true });
      await restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true);
      sender.refusals = 1;
      sender.until = null;
      answer.resolve();
      await settle();
      await settle();
      const now = track(source).mediaStreamTrack;
      expect([client.sender(source) === sender, carries(source), now.enabled && now.readyState === 'live', local(session)[index]]).toEqual([false, now.id, true, true]);
      await session.leave();
    }, 15_000);
  }

  for (const [index, source, turnOn] of [
    [0, 'microphone', (session) => session.setMicrophone(true)],
    [1, 'camera', (session) => session.setCamera(true)],
  ] as [number, Source, (session: Joined) => Promise<void>][]) {
    it(`read as they are after a press that failed, when they could not be turned off (${source})`, async () => {
      const { session } = await join();
      const device = client.captured.findLast((each) => each.source === source)! as unknown as { mute(): Promise<unknown>; unmute(): Promise<unknown> };
      device.mute = () => Promise.reject(new Error('not turned off'));
      await disableLocalSessionTracks(session, { every: true });
      expect([carries(source), local(session)[index]]).toEqual([null, false]);
      device.unmute = () => Promise.reject(new Error('not turned on'));
      expect(await turnOn(session).then(() => 'on', () => 'failed')).toBe('failed');
      let named: object | null = null;
      await restoreSessionTracks(session, { micOn: index === 0, cameraOn: index === 1 }, () => true, (notBack) => { named = notBack; });
      expect(named as object | null).toBeNull();
      await settle();
      const isSending = carries(source) !== null && track(source).mediaStreamTrack.enabled;
      expect([isSending, local(session)[index]]).toEqual([true, true]);
      await session.leave();
    });
  }

  for (const [index, source] of [[0, 'microphone'], [1, 'camera']] as const) {
    it(`send nothing after a press that fails while a recording starts (${source})`, async () => {
      const { session } = await join();
      const device = client.captured.findLast((each) => each.source === source)! as unknown as { mute(): Promise<unknown>; unmute(): Promise<unknown> };
      const mute = device.mute.bind(device);
      device.mute = () => Promise.reject(new Error('not turned off'));
      await disableLocalSessionTracks(session, { every: true });
      device.mute = mute;
      // The page opens the notice only after the press has ended.
      device.unmute = async () => { mayPublish = false; throw new Error('not turned on'); };
      const pressed = source === 'microphone' ? session.setMicrophone(true) : session.setCamera(true);
      expect(await pressed.then(() => 'on', () => 'failed')).toBe('failed');
      const medium = track(source).mediaStreamTrack;
      expect([medium.enabled && medium.readyState === 'live' && carries(source) !== null, local(session)[index]]).toEqual([false, false]);
      await session.leave();
    });
  }

  it('end the capture of a share that was paused before', async () => {
    const { session } = await join();
    await session.setScreenShare(true);
    await Promise.all(SHARE.map((source) => (track(source) as unknown as { pauseUpstream(): Promise<void> }).pauseUpstream()));
    await settle();
    expect([SHARE.map(carries), live(SHARE)]).toEqual([[null, null], 2]);
    for (const source of SHARE) client.unpublishing.set(source, new Promise(() => undefined));
    void disableLocalSessionTracks(session, { every: true });
    expect(live(SHARE)).toBe(0);
    client.unpublishing.clear();
    await session.leave();
  });

  for (const [name, source, turnOn] of [
    ['microphone', 'microphone', (session) => session.setMicrophone(true)],
    ['camera', 'camera', (session) => session.setCamera(true)],
    ['share', 'screen_share', (session) => session.setScreenShare(true)],
  ] as [string, Source, (session: Awaited<ReturnType<typeof join>>['session']) => Promise<void>][]) {
    it(`send nothing of a ${name} whose press ends after they may not be on, however long the client takes`, async () => {
      const { session } = await join();
      await session.setMicrophone(false);
      await session.setCamera(false);
      const never = new Promise<never>(() => undefined);
      for (const each of client.captured) each.mute = () => never;
      for (const each of SHARE) client.unpublishing.set(each, never);
      const confirmed = Promise.withResolvers<void>();
      for (const each of SHARE) client.confirming.set(each, confirmed.promise);
      void turnOn(session);
      if (source === 'screen_share') while (!client.announced.includes(source)) await Bun.sleep(1);
      mayPublish = false;
      confirmed.resolve();
      await settle();
      await settle();
      const { enabled, readyState } = track(source).mediaStreamTrack;
      expect([carries(source), enabled && readyState === 'live']).toEqual([null, false]);
      client.unpublishing.clear();
      await session.leave();
    });
  }

  /** The server has not confirmed the share yet, so the snapshot does not name it. */
  async function sharing() {
    const joined = await join();
    const confirmed = Promise.withResolvers<void>();
    for (const source of SHARE) client.confirming.set(source, confirmed.promise);
    const done = joined.session.setScreenShare(true);
    while (!SHARE.every((source) => client.announced.includes(source))) await Bun.sleep(1);
    expect(local(joined.session)).toEqual([true, true, false, false]);
    return { ...joined, confirm: async () => { confirmed.resolve(); await done; await settle(); } };
  }

  it('take a share on its way off its senders at once, without a wait', async () => {
    const { session, confirm } = await sharing();
    mayPublish = false;
    await disableLocalSessionTracks(session, { every: true });
    await settle();
    expect(SHARE.map(carries)).toEqual([null, null]);
    await confirm();
    expect([live(SHARE), local(session)]).toEqual([0, [false, false, false, false]]);
    await session.leave();
  });

  it('do not let a share on its way out with a later Stay', async () => {
    const { session, pause, resume, confirm } = await sharing();
    await pause();
    const given = SHARE.map(sincePause);
    mayPublish = false;
    await disableLocalSessionTracks(session, { every: true });
    mayPublish = true;
    await resume();
    await confirm();
    expect([given.flatMap((since) => since()).filter((id) => id !== null), live(SHARE), local(session)]).toEqual([[], 0, [false, false, false, false]]);
    await session.leave();
  });

  for (const source of ['microphone', 'camera'] as const) it(`take a ${source} on its way off its sender at once`, async () => {
    const { session } = await join();
    const isMic = source === 'microphone';
    await (client.participant.unpublishTrack as (gone: object) => Promise<void>)(track(source));
    const confirmed = Promise.withResolvers<void>();
    client.confirming.set(source, confirmed.promise);
    client.announced.length = 0;
    const on = isMic ? session.setMicrophone(true) : session.setCamera(true);
    while (!client.announced.includes(source)) await Bun.sleep(1);
    expect(carries(source)).toBe(track(source).mediaStreamTrack.id);
    mayPublish = false;
    const off = disableLocalSessionTracks(session, { every: true });
    await settle();
    expect(carries(source)).toBe(null);
    confirmed.resolve();
    await Promise.all([on, off]);
    await settle();
    expect([carries(source), local(session)]).toEqual([null, [false, false, false, false]]);
    await session.leave();
  });

  it('give a camera no sender that was being turned on again', async () => {
    const { session } = await join();
    await session.setCamera(false);
    const opened = Promise.withResolvers<void>();
    opening.until = opened.promise;
    const given = sincePause('camera');
    const on = session.setCamera(true);
    await settle();
    mayPublish = false;
    const off = disableLocalSessionTracks(session, { every: true });
    opened.resolve();
    opening.until = null;
    await Promise.all([on, off]);
    await settle();
    expect([given().filter((id) => id !== null && id.startsWith('capture-')), carries('camera'), local(session)]).toEqual([[], null, [false, false, false, false]]);
    await session.leave();
  });

  for (const source of ['microphone', 'camera'] as const) it(`come back on a new sender when the old one takes no ${source}`, async () => {
    const { session, pause, resume } = await join();
    await pause();
    await disableLocalSessionTracks(session, { every: true });
    const old = client.sender(source);
    old.refusals = Infinity;
    const opened = Promise.withResolvers<void>();
    opening.until = opened.promise;
    // As with a stored Stay: both begin in the same step.
    const back = restoreSessionTracks(session, { micOn: true, cameraOn: true }, () => true);
    const resumed = resume();
    await settle();
    opened.resolve();
    opening.until = null;
    await Promise.all([back, resumed]);
    await settle();
    expect([local(session), client.sender(source) === old, old.track]).toEqual([[true, true, false, false], false, null]);
    expect([carries('microphone'), carries('camera')]).toEqual([track('microphone').mediaStreamTrack.id, track('camera').mediaStreamTrack.id]);
    await session.leave();
  });
});

describe('a track that the browser does not put back on its sender', () => {

  it('is asked for once more, and then goes on', async () => {
    const { session, pause } = await join();
    await pause();
    client.sender('microphone').refusals = 1;
    expect(await session.resumeSending!(hold)).toBeUndefined();
    expect([carries('microphone'), local(session)]).toEqual([track('microphone').mediaStreamTrack.id, [true, true, false, false]]);
    await session.leave();
  });

  for (const source of ['microphone', 'camera'] as const) it(`turns the ${source} off, and the next press uses a sender of its own`, async () => {
    const { session, pause } = await join();
    await pause();
    const [sender, capture] = [client.sender(source), track(source)];
    sender.refusals = Infinity;
    const isMic = source === 'microphone';
    expect(await session.resumeSending!(hold)).toEqual({ mic: isMic, camera: !isMic, screenShare: false });
    expect([capture.mediaStreamTrack.readyState, local(session)]).toEqual(['ended', [!isMic, isMic, false, false]]);
    await (isMic ? session.setMicrophone(true) : session.setCamera(true));
    await settle();
    expect([client.sender(source) === sender, carries(source)]).toEqual([false, track(source).mediaStreamTrack.id]);
    expect(local(session)).toEqual([true, true, false, false]);
    await session.leave();
  });

  it('turns the microphone off whose sender the browser does not empty in time', async () => {
    const { session, pause } = await join();
    const sender = client.sender('microphone');
    const answer = Promise.withResolvers<void>();
    sender.until = answer.promise;
    void pause();
    await settle();
    const capture = track('microphone').mediaStreamTrack;
    expect(sender.track?.id).toBe(capture.id);
    expect(await session.resumeSending!(hold)).toEqual({ mic: true, camera: false, screenShare: false });
    expect([capture.readyState, local(session)]).toEqual(['ended', [false, true, false, false]]);
    answer.resolve();
    await settle();
    expect(local(session)).toEqual([false, true, false, false]);
    await session.leave();
  });

  for (const source of SHARE) it(`stops the whole share for its ${source}`, async () => {
    const { session, pause } = await join();
    await session.setScreenShare(true);
    await pause();
    client.sender(source).refusals = Infinity;
    expect(await session.resumeSending!(hold)).toEqual({ mic: false, camera: false, screenShare: true });
    expect([SHARE.map((each) => track(each).mediaStreamTrack.readyState), local(session)]).toEqual([['ended', 'ended'], [true, true, false, false]]);
    await session.leave();
  });

  it('is not named when its device was off', async () => {
    const { session, pause } = await join();
    await session.setMicrophone(false);
    await pause();
    client.sender('microphone').refusals = Infinity;
    expect(await session.resumeSending!(hold)).toBeUndefined();
    await session.setMicrophone(true);
    await settle();
    expect([carries('microphone'), local(session)]).toEqual([track('microphone').mediaStreamTrack.id, [true, true, false, false]]);
    await session.leave();
  });

  it('is left to the next pause when that has begun meanwhile', async () => {
    const { session, pause } = await join();
    await pause();
    client.sender('microphone').refusals = Infinity;
    const resuming = session.resumeSending!(hold);
    const next = {};
    await session.pauseSending!(next);
    expect([await resuming, local(session)]).toEqual([undefined, [true, true, false, false]]);
    client.sender('microphone').refusals = 0;
    await session.resumeSending!(next);
    expect(carries('microphone')).toBe(track('microphone').mediaStreamTrack.id);
    await session.leave();
  });
});

describe('a share that the server confirms after a wait', () => {
  for (const source of SHARE) it(`stops as a whole when the browser does not put its ${source} back, and its press says so`, async () => {
    const { session, pause, resume } = await join();
    const confirmed = Promise.withResolvers<void>();
    for (const each of SHARE) client.confirming.set(each, confirmed.promise);
    const sharing = session.setScreenShare(true).then(() => 'shared', () => 'not shared');
    while (!SHARE.every((each) => client.announced.includes(each))) await Bun.sleep(1);
    const captures = SHARE.map(track);
    await pause();
    client.sender(source).refusals = Infinity;
    await resume();
    confirmed.resolve();
    expect(await sharing).toBe('not shared');
    expect([captures.map(({ mediaStreamTrack }) => mediaStreamTrack.readyState), local(session)]).toEqual([['ended', 'ended'], [true, true, false, false]]);
    // The browser's window opens only with the next press.
    expect(client.captured.filter((each) => each.source === source).length).toBe(1);
    client.confirming.clear();
    await session.setScreenShare(true);
    expect([SHARE.map(carries), local(session)]).toEqual([SHARE.map((each) => track(each).mediaStreamTrack.id), [true, true, true, true]]);
    await session.leave();
  });
});

describe('a sender that is made while sending waits', () => {
  it('stays empty when sending goes on, if its track may not go out', async () => {
    const { session, pause, resume } = await join();
    const [measured, confirmed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    client.measuring.set('screen_share', measured.promise);
    client.confirming.set('screen_share', confirmed.promise);
    const sharing = session.setScreenShare(true);
    await settle();
    await pause();
    mayPublish = false;
    measured.resolve();
    await settle();
    await resume();
    expect(client.sender('screen_share').history.slice(1).filter((id) => id !== null)).toEqual([]);
    confirmed.resolve();
    await sharing;
    await session.leave();
  });

  const engine = () => (clientRoom as unknown as { engine: { emit(event: string, ...args: unknown[]): boolean } }).engine;

  it('is empty from the start on a new connection, and carries the same capture when sending goes on', async () => {
    const { session, pause, resume } = await join();
    for (const each of client.captured) (each as unknown as ClientTrack).restartTrack = async () => undefined;
    await pause();
    const old = client.sender('microphone');
    engine().emit('restarting');
    const participant = { sid: 'PA_2', identity: 'alex-morgan', attributes: {}, tracks: [], version: 1 };
    engine().emit('signalRestarted', { participant, otherParticipants: [], enabledPublishCodecs: [], room: { sid: 'RM_1', metadata: '', activeRecording: false } }, new AbortController().signal);
    await Bun.sleep(80);
    engine().emit('restarted');
    await Bun.sleep(80);
    const sender = client.sender('microphone');
    const capture = track('microphone').mediaStreamTrack.id;
    expect([sender === old, sender.track, sender.history]).toEqual([false, null, [capture, null]]);
    await resume();
    expect([sender.track?.id, old.track]).toEqual([capture, null]);
    await session.leave();
  });
});
