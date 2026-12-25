// What a joined session publishes through a full reconnect when a recording starts during the cut. The room, its
// participant and the order of its steps are the real client's: the client applies the server's answer, publishes the
// devices again, and only then reports the connection and the recording. `publish` and the devices are stand-ins.
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { installFakeMediaClasses, standInForServer } from './publishingClient';

const realClient = { ...(await import('livekit-client')) };
realClient.setLogLevel('silent');

type Client = ReturnType<typeof standInForServer>;
let client: Client;
let room: InstanceType<typeof realClient.Room>;

class JoinedRoom extends realClient.Room {
  constructor(options?: object) {
    super(options);
    const done = async () => undefined;
    Object.assign(this, { connect: done, disconnect: done, state: realClient.ConnectionState.Connected });
    Object.assign(this.localParticipant, { publishData: done });
    client = standInForServer(realClient, this);
    room = this;
  }
}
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

/** The new connection, with what the server says about a recording in its answer. */
async function back(activeRecording: boolean) {
  for (const track of client.captured) (track as unknown as { restartTrack(): Promise<void> }).restartTrack = async () => undefined;
  const answer = {
    participant: { sid: 'PA_2', identity: 'alex-morgan', attributes: {}, tracks: [], version: 1 },
    otherParticipants: [], enabledPublishCodecs: [], room: { sid: 'RM_1', metadata: '', activeRecording },
  };
  engine().emit('signalRestarted', answer, new AbortController().signal);
  engine().emit('restarted');
  // A refused track keeps the client for 50 ms.
  await Bun.sleep(120);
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
