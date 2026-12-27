import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { MEDIA_TOPICS } from '../mediaSession';

const RoomEvent = {
  Connected: 'connected',
  Reconnecting: 'reconnecting',
  SignalReconnecting: 'signalReconnecting',
  Reconnected: 'reconnected',
  Disconnected: 'disconnected',
  ConnectionStateChanged: 'connectionStateChanged',
  ConnectionQualityChanged: 'connectionQualityChanged',
  ParticipantConnected: 'participantConnected',
  ParticipantDisconnected: 'participantDisconnected',
  TrackPublished: 'trackPublished',
  TrackSubscribed: 'trackSubscribed',
  TrackUnpublished: 'trackUnpublished',
  TrackUnsubscribed: 'trackUnsubscribed',
  TrackMuted: 'trackMuted',
  TrackUnmuted: 'trackUnmuted',
  LocalTrackPublished: 'localTrackPublished',
  LocalTrackUnpublished: 'localTrackUnpublished',
  ActiveSpeakersChanged: 'activeSpeakersChanged',
  DataReceived: 'dataReceived',
} as const;

const ConnectionState = {
  Disconnected: 'disconnected',
  Connecting: 'connecting',
  Connected: 'connected',
  Reconnecting: 'reconnecting',
  SignalReconnecting: 'signalReconnecting',
} as const;

const DisconnectReason = {
  UNKNOWN_REASON: 0,
  CLIENT_INITIATED: 1,
  DUPLICATE_IDENTITY: 2,
  SERVER_SHUTDOWN: 3,
  PARTICIPANT_REMOVED: 4,
  ROOM_DELETED: 5,
  STATE_MISMATCH: 6,
  JOIN_FAILURE: 7,
  MIGRATION: 8,
  SIGNAL_CLOSE: 9,
  ROOM_CLOSED: 10,
  USER_UNAVAILABLE: 11,
  USER_REJECTED: 12,
  SIP_TRUNK_FAILURE: 13,
} as const;

const Track = {
  Source: {
    Camera: 'camera',
    Microphone: 'microphone',
    ScreenShare: 'screen_share',
    ScreenShareAudio: 'screen_share_audio',
  },
} as const;

const MUSIC_STEREO = { preset: 'musicStereo' } as const;
const ParticipantKind = { STANDARD: 0, INGRESS: 1, EGRESS: 2, SIP: 3, AGENT: 4 } as const;

class FakeParticipant {
  kind: number = 0;
  hidden = false;
  permissions = { hidden: false, recorder: false };
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isScreenShareEnabled = false;
  isSpeaking = false;
  publications = new Map<string, unknown>();

  constructor(
    public identity: string,
    public metadata?: string
  ) {}

  getTrackPublication(): unknown {
    return undefined;
  }
}

class FakeLocalParticipant extends FakeParticipant {
  async setMicrophoneEnabled(enabled: boolean): Promise<undefined> {
    this.isMicrophoneEnabled = enabled;
    return undefined;
  }

  async setCameraEnabled(enabled: boolean): Promise<undefined> {
    this.isCameraEnabled = enabled;
    return undefined;
  }

  async setScreenShareEnabled(enabled: boolean): Promise<undefined> {
    this.isScreenShareEnabled = enabled;
    return undefined;
  }

  async publishData(): Promise<void> {}
}

class FakeTransport {
  connectionState = 'connected';
  iceConnectionState = 'connected';
  packetsReceived = 0;
  responsesReceived = 0;

  getConnectionState(): string {
    return this.connectionState;
  }

  getICEConnectionState(): string {
    return this.iceConnectionState;
  }

  getStats(): Promise<Map<string, unknown>> {
    return Promise.resolve(
      new Map<string, unknown>([
        ['inbound-1', { type: 'inbound-rtp', packetsReceived: this.packetsReceived }],
        ['pair-1', { type: 'candidate-pair', responsesReceived: this.responsesReceived }],
      ])
    );
  }
}

class FakeRoom {
  static lastInstance: FakeRoom | null = null;

  state: string = ConnectionState.Disconnected;
  activeSpeakers: FakeParticipant[] = [];
  remoteParticipants = new Map<string, FakeParticipant>();
  engine = {
    pcManager: {
      publisher: new FakeTransport(),
      subscriber: undefined as FakeTransport | undefined,
    },
  };
  localParticipant = new FakeLocalParticipant('alex-morgan');
  private handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(public options: Record<string, unknown>) {
    FakeRoom.lastInstance = this;
  }

  on(event: string, fn: (...args: unknown[]) => void): this {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(fn);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      fn(...args);
    }
  }

  async connect(): Promise<void> {
    this.state = ConnectionState.Connected;
  }

  async disconnect(): Promise<void> {
    this.state = ConnectionState.Disconnected;
    this.emit(RoomEvent.Disconnected, DisconnectReason.CLIENT_INITIATED);
  }
}

// A module mock outlives its file, and other files of the same run read the real client.
const realClient = { ...(await import('livekit-client')) };
afterAll(() => {
  mock.module('livekit-client', () => realClient);
});
mock.module('livekit-client', () => ({
  Room: FakeRoom,
  RoomEvent,
  Track,
  DisconnectReason,
  ConnectionState,
  ParticipantKind,
  VideoQuality: { LOW: 0, HIGH: 2 },
  AudioPresets: { musicStereo: MUSIC_STEREO },
}));

const { createLiveKitAdapter } = await import('../livekitSession');

async function flushPoll(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const baseOptions = {
  serverUrl: 'wss://livekit.achilles.local',
  token: 'jwt-token-1',
  identity: 'alex-morgan',
  userId: '94bcde57-5863-5a56-8dac-48bc39c90cef',
  meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
  micOn: true,
  cameraOn: false,
};

describe('createLiveKitAdapter connection drop', () => {
  beforeEach(() => {
    FakeRoom.lastInstance = null;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('marks your own connection lost when the PC reports disconnected, with no room event', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const transport = room.engine.pcManager.publisher;
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();

    transport.connectionState = 'disconnected';
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');

    transport.connectionState = 'connected';
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.useRealTimers();
    await session.leave();
  });

  it('marks your own connection lost when ICE fails, with no room event', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const transport = room.engine.pcManager.publisher;
    jest.advanceTimersByTime(1000);
    await flushPoll();
    transport.iceConnectionState = 'failed';
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    jest.useRealTimers();
    await session.leave();
  });

  it('shows no own lost mark in a quiet solo room whose transport stays connected', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const transport = room.engine.pcManager.publisher;
    for (let poll = 0; poll < 30; poll += 1) {
      transport.responsesReceived += 1;
      jest.advanceTimersByTime(1000);
      await flushPoll();
    }
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.useRealTimers();
    await session.leave();
  });

  it('shows no own lost mark for a transport that never connected', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const transport = room.engine.pcManager.publisher;
    transport.connectionState = 'connecting';
    transport.iceConnectionState = 'connecting';
    jest.advanceTimersByTime(2000);
    await flushPoll();
    transport.connectionState = 'disconnected';
    transport.iceConnectionState = 'disconnected';
    jest.advanceTimersByTime(2000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.useRealTimers();
    await session.leave();
  });

  it('marks your own connection lost when transport activity stalls for the stall window', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const transport = room.engine.pcManager.publisher;
    transport.packetsReceived = 400;
    transport.responsesReceived = 10;
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();

    for (let poll = 0; poll < 6; poll += 1) {
      jest.advanceTimersByTime(1000);
      await flushPoll();
    }
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');

    transport.packetsReceived = 900;
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.useRealTimers();
    await session.leave();
  });

  it('ignores buffered poor and good quality for you while you are reconnecting', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');

    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', room.localParticipant);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    room.emit(RoomEvent.ConnectionQualityChanged, 'good', room.localParticipant);
    jest.advanceTimersByTime(10000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');

    room.emit(RoomEvent.Reconnected);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', room.localParticipant);
    jest.advanceTimersByTime(3000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('poor');
    jest.useRealTimers();
    await session.leave();
  });

  it('ignores buffered quality for you while the transport monitor reports the link down', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const transport = room.engine.pcManager.publisher;
    jest.advanceTimersByTime(1000);
    await flushPoll();
    transport.connectionState = 'disconnected';
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');

    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', room.localParticipant);
    room.emit(RoomEvent.ConnectionQualityChanged, 'good', room.localParticipant);
    jest.advanceTimersByTime(6000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');

    transport.connectionState = 'connected';
    jest.advanceTimersByTime(1000);
    await flushPoll();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.useRealTimers();
    await session.leave();
  });

  it('removes a kicked participant at once instead of holding a placeholder', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan, DisconnectReason.PARTICIPANT_REMOVED);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
    await session.leave();
  });

  it('removes a client-initiated disconnect at once, with no goodbye packet', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan, DisconnectReason.CLIENT_INITIATED);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
    await session.leave();
  });

  it('holds the placeholder for an unknown disconnect reason', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan, DisconnectReason.UNKNOWN_REASON);
    const held = session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee');
    expect(held).toHaveLength(1);
    expect(held[0].connectionQuality).toBe('lost');
    await session.leave();
  });

  it('holds no placeholder when the same user is already back under a new identity', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const metadata = JSON.stringify({ userId: 'user-jordan' });
    const oldJordan = new FakeParticipant('jordan-lee', metadata);
    room.remoteParticipants.set(oldJordan.identity, oldJordan);
    room.emit(RoomEvent.ParticipantConnected, oldJordan);
    const newJordan = new FakeParticipant('jordan-phone', metadata);
    room.remoteParticipants.set(newJordan.identity, newJordan);
    room.emit(RoomEvent.ParticipantConnected, newJordan);

    room.remoteParticipants.delete(oldJordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, oldJordan, undefined);
    const back = session.getSnapshot().participants.filter((p) => p.userId === 'user-jordan');
    expect(back).toHaveLength(1);
    expect(back[0].identity).toBe('jordan-phone');
    expect(back[0].connectionQuality).toBeUndefined();

    const encoder = new TextEncoder();
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ state: 'left' })),
      newJordan,
      undefined,
      MEDIA_TOPICS.presence
    );
    room.remoteParticipants.delete(newJordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, newJordan, undefined);
    expect(
      session.getSnapshot().participants.filter((p) => p.userId === 'user-jordan')
    ).toHaveLength(0);
    await session.leave();
  });
});

describe('createLiveKitAdapter quality marks when the link returns', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  function remoteWithCamera(identity: string) {
    const asked: Array<number | string> = [];
    let quality: number | undefined;
    const camera = {
      source: Track.Source.Camera,
      get videoQuality() {
        return quality;
      },
      setVideoQuality(value: number) {
        quality = value;
        asked.push(value);
      },
      setVideoDimensions({ width, height }: { width: number; height: number }) {
        quality = undefined;
        asked.push(`${width}x${height}`);
      },
    };
    const trackPublications = new Map([['TR_camera', camera]]);
    return { remote: Object.assign(new FakeParticipant(identity), { trackPublications }), asked };
  }

  async function connectOnPoorLink() {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const { remote, asked } = remoteWithCamera('jordan-lee');
    room.remoteParticipants.set(remote.identity, remote);
    Object.assign(room.localParticipant, { connectionQuality: 'poor' });
    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', room.localParticipant);
    jest.advanceTimersByTime(3000);
    await flushPoll();
    expect(asked).toEqual([0]);
    const ownMark = () => session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality;
    const poll = async (state: string) => {
      room.engine.pcManager.publisher.connectionState = state;
      jest.advanceTimersByTime(1000);
      await flushPoll();
    };
    const leave = async () => {
      jest.useRealTimers();
      await session.leave();
    };
    return { session, room, asked, ownMark, poll, leave };
  }

  async function hold() {
    jest.advanceTimersByTime(3000);
    await flushPoll();
  }

  it('marks a still poor link again when the monitor sees it return after a reconnect', async () => {
    const { room, asked, ownMark, poll, leave } = await connectOnPoorLink();
    await poll('disconnected');
    expect(ownMark()).toBe('lost');

    room.emit(RoomEvent.Reconnecting);
    room.emit(RoomEvent.Reconnected);
    await poll('connected');
    await hold();

    expect(ownMark()).toBe('poor');
    expect(asked.at(-1)).toBe(0);
    await leave();
  });

  it('marks a still poor link again when it drops and returns with no reconnect', async () => {
    const { asked, ownMark, poll, leave } = await connectOnPoorLink();
    await poll('disconnected');
    await poll('connected');
    await hold();

    expect(ownMark()).toBe('poor');
    expect(asked.at(-1)).toBe(0);
    await leave();
  });

  it('asks for low new camera publications after a full reconnect on a still poor link', async () => {
    const { room, leave } = await connectOnPoorLink();
    room.emit(RoomEvent.Reconnecting);
    const { remote, asked } = remoteWithCamera('jordan-lee');
    room.remoteParticipants.set(remote.identity, remote);
    room.emit(RoomEvent.TrackSubscribed);
    room.emit(RoomEvent.Reconnected);
    await hold();

    expect(asked).toEqual([0, '1920x1080', 0]);
    await leave();
  });

  it('does not bring back your own lost mark after a reconnect, only that of others', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const { remote, asked } = remoteWithCamera('jordan-lee');
    Object.assign(remote, { connectionQuality: 'lost' });
    room.remoteParticipants.set(remote.identity, remote);
    Object.assign(room.localParticipant, { connectionQuality: 'lost' });

    room.emit(RoomEvent.Reconnected);

    const marks = session.getSnapshot().participants.map((p) => p.connectionQuality);
    expect(marks).toEqual([undefined, 'lost']);
    expect(asked).toEqual([]);
    jest.useRealTimers();
    await session.leave();
  });
});
