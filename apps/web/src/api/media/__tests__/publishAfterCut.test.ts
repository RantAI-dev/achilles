// What a joined session publishes through a full reconnect when a recording starts during the cut. The room, its
// participant and the order of its steps are the real client's: the client applies the server's answer, publishes the
// devices again, and only then reports the connection and the recording. `publish` and the devices are stand-ins.
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { installFakeMediaClasses, joinedRoom, type standInForServer } from './publishingClient';

const realClient = { ...(await import('livekit-client')) };
realClient.setLogLevel('silent');

type Client = ReturnType<typeof standInForServer>;
let client: Client;
let room: InstanceType<typeof realClient.Room>;

const JoinedRoom = joinedRoom(realClient, (joined, standIns) => { room = joined; client = standIns; });
mock.module('livekit-client', () => ({ ...realClient, Room: JoinedRoom }));
let removeFakes = (): void => undefined;
beforeAll(() => { removeFakes = installFakeMediaClasses(); });
afterAll(() => {
  removeFakes();
  mock.module('livekit-client', () => realClient);
});

const { createLiveKitAdapter } = await import('../livekitSession');

/** The page allows devices only while the room is not recording, and nothing asks for a hold. */
const join = () =>
  createLiveKitAdapter().connect({
    serverUrl: 'wss://media.test', token: 'token', identity: 'alex-morgan', userId: 'user-1', meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
    micOn: true, cameraOn: true, suppressAutoPublishIfRecording: true, isRecordingConsented: (recording) => !recording,
  });

const engine = () => (room as unknown as { engine: { emit(event: string, ...args: unknown[]): boolean } }).engine;
const cut = () => { engine().emit('restarting'); };

/** The new connection, with what the server says about a recording in its answer. The client publishes again here. */
async function signalBack(activeRecording: boolean) {
  for (const track of client.captured) (track as unknown as { restartTrack(): Promise<void> }).restartTrack = async () => undefined;
  const answer = {
    participant: { sid: 'PA_2', identity: 'alex-morgan', attributes: {}, tracks: [], version: 1 },
    otherParticipants: [], enabledPublishCodecs: [], room: { sid: 'RM_1', metadata: '', activeRecording },
  };
  engine().emit('signalRestarted', answer, new AbortController().signal);
  // A refused track keeps the client for 50 ms.
  await Bun.sleep(120);
}

/** The client reports `Reconnected`. */
async function complete() {
  engine().emit('restarted');
  await Bun.sleep(120);
}

async function back(activeRecording: boolean) {
  await signalBack(activeRecording);
  await complete();
}

const ALL = ['camera', 'microphone', 'screen_share', 'screen_share_audio'];
const sources = (tracks: { source: string }[]) => tracks.map((track) => track.source).toSorted();

/** In the room with a share, which the server has confirmed like the other tracks. */
async function joinWithShare() {
  const session = await join();
  client.serverLists('camera', 'microphone');
  await session.setScreenShare(true);
  client.announced.length = 0;
  client.carried.length = 0;
  return session;
}

/** The share is on its way when the connection is cut: the client still waits for its first picture. */
async function cutWhileMeasuring() {
  const session = await join();
  client.serverLists('camera', 'microphone');
  client.carried.length = 0;
  const picture = Promise.withResolvers<void>();
  client.measuring.set('screen_share', picture.promise);
  const sharing = session.setScreenShare(true);
  // Its sound has nothing to wait for, and belongs to the connection before the cut.
  while (!client.carried.includes('screen_share_audio')) await Bun.sleep(1);
  cut();
  client.carried.length = 0;
  return { session, sharing, picture };
}

/** The browser's question which window to share stays open until `choose` is called. */
function holdPicker() {
  let choose = () => {};
  const chosen = new Promise<void>((resolve) => { choose = resolve; });
  const { participant, capture } = client;
  participant.requireVideoPublisher = () => ({
    createScreenTracks: async () => { await chosen; return [capture('screen_share'), capture('screen_share_audio')]; },
  });
  return { choose };
}

const shareSoundOn = (session: Awaited<ReturnType<typeof join>>) => session.getSnapshot().participants.find((p) => p.isLocal)!.screenShareAudioOn;
const live = () => client.captured.filter((track) => track.mediaStreamTrack.readyState === 'live' && !track.isMuted).map((track) => track.source);

describe('a full reconnect of a joined room', () => {
  it('publishes the devices again when no recording runs', async () => {
    const session = await join();
    client.announced.length = 0;
    cut();
    await back(false);
    expect(client.announced.toSorted()).toEqual(['camera', 'microphone']);
    expect(session.getSnapshot()).toMatchObject({ connection: 'connected', reconnectEpoch: 1, isRecording: false });
    await session.leave();
  });

  it('publishes nothing when a recording started during the cut, and reports the recording', async () => {
    const session = await join();
    client.announced.length = 0;
    const reported: (boolean | undefined)[] = [];
    session.subscribe(() => { reported.push(session.getSnapshot().isRecording); });
    cut();
    await back(true);
    expect([client.announced, live()]).toEqual([[], []]);
    expect(reported).toContain(true);
    expect(session.getSnapshot()).toMatchObject({ connection: 'connected', reconnectEpoch: 1, isRecording: true });
    await session.leave();
  });

  for (const [name, answered] of [['during the cut', true], ['after it', false]] as const) {
    it(`publishes no share whose window was chosen ${name} when a recording started during the cut`, async () => {
      const session = await join();
      client.announced.length = 0;
      const picker = holdPicker();
      const sharing = session.setScreenShare(true).catch(() => undefined);
      cut();
      if (answered) picker.choose();
      await back(true);
      picker.choose();
      await sharing;
      expect([client.announced, live(), session.getSnapshot().isRecording]).toEqual([[], [], true]);
      expect(client.captured.map((track) => track.source)).toContain('screen_share');
      await session.leave();
    });
  }

  it('reports the connection while the browser still asks which window to share', async () => {
    const session = await join();
    const picker = holdPicker();
    const sharing = session.setScreenShare(true).catch(() => undefined);
    cut();
    const began = performance.now();
    const reported = new Promise<number>((resolve) => {
      session.subscribe(() => { if (session.getSnapshot().reconnectEpoch === 1) resolve(performance.now() - began); });
    });
    await back(true);
    expect(await reported).toBeLessThan(2000);
    expect(live()).toEqual([]);
    picker.choose();
    await sharing;
    expect(live()).toEqual([]);
    await session.leave();
  }, 15_000);
});

describe('until a full reconnect is decided', () => {
  const shown = (session: Awaited<ReturnType<typeof join>>) => {
    const { micOn, cameraOn, screenSharing } = session.getSnapshot().participants.find((p) => p.isLocal)!;
    return { micOn, cameraOn, screenSharing };
  };

  it('keeps every track back, and then publishes the same ones without a new capture', async () => {
    const session = await joinWithShare();
    cut();
    await signalBack(false);
    expect([client.announced, sources(client.captured), live().toSorted()]).toEqual([[], ALL, ALL]);
    expect(shown(session)).toEqual({ micOn: true, cameraOn: true, screenSharing: true });
    await complete();
    client.serverLists(...ALL);
    await Bun.sleep(120);
    expect([client.carried.toSorted(), sources(client.captured), live().toSorted()]).toEqual([ALL, ALL, ALL]);
    expect(shown(session)).toEqual({ micOn: true, cameraOn: true, screenSharing: true });
    await session.leave();
  });

  it('keeps a track back through a second restart in the same cut', async () => {
    const session = await joinWithShare();
    cut();
    await signalBack(false);
    cut();
    await back(false);
    client.serverLists(...ALL);
    await Bun.sleep(120);
    expect([client.announced.toSorted(), live().toSorted()]).toEqual([ALL, ALL]);
    await session.leave();
  });

  it('publishes a track again whose publication the next cut has ended', async () => {
    const session = await joinWithShare();
    cut();
    await signalBack(false);
    // The client takes an announcement back when the connection that carried it is closed.
    const announcing = Promise.withResolvers<void>();
    client.measuring.set('microphone', announcing.promise);
    await complete();
    client.serverLists(...ALL);
    await Bun.sleep(120);
    cut();
    announcing.reject(new Error('Cancelled publication by calling unpublish'));
    client.measuring.clear();
    client.carried.length = 0;
    await back(false);
    client.serverLists(...ALL);
    await Bun.sleep(120);
    expect(client.carried).toContain('microphone');
    expect([shown(session).micOn, live().toSorted()]).toEqual([true, ALL]);
    await session.leave();
  });

  it('stops the kept tracks when they may not go out after it', async () => {
    const session = await joinWithShare();
    cut();
    await back(true);
    expect([client.announced, live(), shown(session)]).toEqual([[], [], { micOn: false, cameraOn: false, screenSharing: false }]);
    await session.leave();
  });

  it('does not bring back what the person turned off or ended meanwhile', async () => {
    const session = await joinWithShare();
    cut();
    await signalBack(false);
    await session.setCamera(false);
    client.captured.find((track) => track.source === 'screen_share')!.mediaStreamTrack.readyState = 'ended';
    expect(shown(session)).toEqual({ micOn: true, cameraOn: false, screenSharing: true });
    await complete();
    expect(client.announced).not.toContain('camera');
    expect(client.announced).not.toContain('screen_share');
    expect(shown(session)).toEqual({ micOn: true, cameraOn: false, screenSharing: false });
    // The sound of a share goes with its picture.
    expect([client.announced, live(), shareSoundOn(session)]).toEqual([['microphone'], ['microphone'], false]);
    await session.leave();
  });

  it('stops the sound of a share whose picture does not get out on the new connection', async () => {
    const session = await joinWithShare();
    cut();
    await signalBack(false);
    const announcing = Promise.withResolvers<void>();
    client.measuring.set('screen_share', announcing.promise);
    await complete();
    client.serverLists(...ALL);
    await Bun.sleep(120);
    expect([client.carried.includes('screen_share_audio'), shareSoundOn(session)]).toEqual([true, true]);
    announcing.reject(new Error('the server refused the track'));
    await Bun.sleep(120);
    expect([live().toSorted(), shareSoundOn(session)]).toEqual([['camera', 'microphone'], false]);
    expect([...client.participant.trackPublications.keys()].toSorted()).toEqual(['camera', 'microphone']);
    await session.leave();
  });

  it('turns a muted device on only after it', async () => {
    const session = await join();
    await session.setMicrophone(false);
    client.carried.length = 0;
    cut();
    await signalBack(false);
    const on = session.setMicrophone(true);
    await Bun.sleep(20);
    expect([client.carried, shown(session).micOn]).toEqual([[], false]);
    await complete();
    await on;
    expect(shown(session)).toEqual({ micOn: true, cameraOn: true, screenSharing: false });
    expect(sources(client.captured)).toEqual(['camera', 'microphone']);
    await session.leave();
  });

  for (const by of ['the page', 'the person'] as const) it(`leaves a device off that was still on its way on at the cut and that ${by} turns off`, async () => {
    const session = await join();
    await session.setMicrophone(false);
    const microphone = client.captured.find((track) => track.source === 'microphone')!;
    // The client turns one track on and off in turn, and opening the device can take seconds.
    const isOpen = await (microphone as unknown as { muteLock: { lock(): Promise<() => void> } }).muteLock.lock();
    const on = session.setMicrophone(true);
    await Bun.sleep(5);
    cut();
    client.carried.length = 0;
    await signalBack(by === 'the page');
    const off = by === 'the person' && session.setMicrophone(false);
    await complete();
    isOpen();
    await Promise.all([on, off]);
    await Bun.sleep(20);
    expect([client.carried, shown(session).micOn]).toEqual([by === 'the page' ? [] : ['camera'], false]);
    expect(live()).not.toContain('microphone');
    await session.leave();
  });

  for (const how of ['leave', 'disconnect'] as const) {
    it(`stops the kept tracks when the session ends (${how})`, async () => {
      const session = await joinWithShare();
      cut();
      await signalBack(false);
      const on = session.setCamera(false).then(() => session.setCamera(true));
      if (how === 'leave') await session.leave();
      else room.emit(realClient.RoomEvent.Disconnected);
      await on;
      expect([client.announced, live(), client.captured.length]).toEqual([[], [], 4]);
      await session.leave();
    });
  }
});

describe('a share whose picture ends in the browser', () => {
  /** The browser ends one capture, and the client takes that track back by itself. */
  const ends = async (source: string) => {
    const track = client.captured.find((each) => each.source === source)!;
    track.mediaStreamTrack.readyState = 'ended';
    await (client.participant.unpublishTrack as (ended: object) => Promise<void>)(track);
    await Bun.sleep(5);
  };

  it('stops its sound too, and the next share has its own', async () => {
    const session = await joinWithShare();
    await ends('screen_share');
    expect([live().toSorted(), shareSoundOn(session)]).toEqual([['camera', 'microphone'], false]);
    await session.setScreenShare(true);
    expect([live().toSorted(), shareSoundOn(session)]).toEqual([['camera', 'microphone', 'screen_share', 'screen_share_audio'], true]);
    await session.leave();
  });

  it('goes on without sound when only that has ended', async () => {
    const session = await joinWithShare();
    await ends('screen_share_audio');
    expect(live().toSorted()).toEqual(['camera', 'microphone', 'screen_share']);
    await session.leave();
  });
});

describe('a share that is on its way when the connection is cut', () => {
  it('sends nothing until the reconnect is decided, and then goes on', async () => {
    const { session, sharing, picture } = await cutWhileMeasuring();
    await signalBack(false);
    picture.resolve();
    await sharing;
    await Bun.sleep(20);
    expect(client.carried).toEqual([]);
    client.measuring.clear();
    await complete();
    client.serverLists(...ALL);
    await Bun.sleep(120);
    expect(client.carried.toSorted()).toEqual(['camera', 'microphone', 'screen_share', 'screen_share_audio']);
    expect(client.captured.filter((track) => track.source === 'screen_share')).toHaveLength(1);
    expect([...client.participant.trackPublications.keys()].toSorted()).toEqual(['camera', 'microphone', 'screen_share', 'screen_share_audio']);
    await session.leave();
  });

  it('sends nothing and stops when it may not go out afterwards', async () => {
    const { session, sharing, picture } = await cutWhileMeasuring();
    await signalBack(true);
    picture.resolve();
    await sharing;
    await complete();
    expect([client.carried, live(), [...client.participant.trackPublications.keys()]]).toEqual([[], [], []]);
    await session.leave();
  });

  it('sends nothing when its picture comes only after a reconnect that keeps it off', async () => {
    const { session, sharing, picture } = await cutWhileMeasuring();
    await back(true);
    picture.resolve();
    await sharing;
    await Bun.sleep(20);
    expect([client.carried, live(), [...client.participant.trackPublications.keys()]]).toEqual([[], [], []]);
    await session.leave();
  });
});
