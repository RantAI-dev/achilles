import { afterAll, afterEach, describe, expect, it, jest, mock } from 'bun:test';
import { MEDIA_TOPICS } from '../mediaSession';
import { PRESENCE_TTL_MS } from '../roomPresence';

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

const DisconnectReason = { CLIENT_INITIATED: 1, PARTICIPANT_REMOVED: 4, ROOM_DELETED: 5, SIGNAL_CLOSE: 9 } as const;

const Track = {
  Source: {
    Camera: 'camera',
    Microphone: 'microphone',
    ScreenShare: 'screen_share',
    ScreenShareAudio: 'screen_share_audio',
  },
} as const;

const ParticipantKind = { STANDARD: 0, INGRESS: 1, EGRESS: 2, SIP: 3, AGENT: 4 } as const;

class FakeParticipant {
  identity: string;
  metadata?: string;
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isScreenShareEnabled = false;
  isSpeaking = false;
  constructor(identity: string, metadata?: string) {
    this.identity = identity;
    this.metadata = metadata;
  }
  getTrackPublication(): undefined {
    return undefined;
  }
}

class FakeLocalParticipant extends FakeParticipant {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  publishedData: Array<{ payload: Uint8Array; options: Record<string, unknown> }> = [];
  events: string[] = [];
  async setMicrophoneEnabled(enabled: boolean): Promise<undefined> {
    this.events.push('setMicrophoneEnabled');
    this.micCalls.push(enabled);
    this.isMicrophoneEnabled = enabled;
    return undefined;
  }
  async setCameraEnabled(enabled: boolean): Promise<undefined> {
    this.camCalls.push(enabled);
    this.isCameraEnabled = enabled;
    return undefined;
  }
  async setScreenShareEnabled(): Promise<undefined> {
    return undefined;
  }
  async publishData(payload: Uint8Array, options: Record<string, unknown> = {}): Promise<void> {
    this.events.push(`publishData:${String(options.topic)}`);
    this.publishedData.push({ payload, options });
  }
}

class FakeRoom {
  static lastInstance: FakeRoom | null = null;
  state: string = ConnectionState.Disconnected;
  activeSpeakers: FakeParticipant[] = [];
  remoteParticipants = new Map<string, FakeParticipant>();
  localParticipant = new FakeLocalParticipant('alex-morgan');
  disconnectCalls = 0;
  events: string[] = [];
  private handlers = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(public options: Record<string, unknown>) {
    FakeRoom.lastInstance = this;
    this.localParticipant.events = this.events;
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
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
  }
  static async getLocalDevices(): Promise<unknown[]> {
    return [];
  }
  getActiveDevice(): undefined {
    return undefined;
  }
  async switchActiveDevice(): Promise<boolean> {
    return true;
  }
  async connect(): Promise<void> {
    this.state = ConnectionState.Connected;
  }
  async disconnect(): Promise<void> {
    this.events.push('disconnect');
    this.disconnectCalls += 1;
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
  AudioPresets: { musicStereo: { preset: 'musicStereo' } },
}));

const { createLiveKitAdapter } = await import('../livekitSession');

// The roster the session resolves sender identities through: participantId -> userId.
const roster = new Map<string, string>([
  ['guest-1', 'guest-user-1'],
  ['guest-2', 'guest-user-1'],
  ['victim-1', 'victim-user-1'],
]);

const baseOptions = {
  serverUrl: 'wss://livekit.achilles.local',
  token: 'jwt-token-1',
  identity: 'alex-morgan',
  userId: '94bcde57-5863-5a56-8dac-48bc39c90cef',
  meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
  micOn: true,
  cameraOn: false,
  resolveParticipant: (identity: string): string | null => roster.get(identity) ?? null,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function presencePayload(data: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(data));
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('presence hints in livekitSession', () => {
  afterEach(() => {
    jest.useRealTimers();
    FakeRoom.lastInstance = null;
  });

  it('shows a guest from a joined packet whose participant is not yet connected', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'guest-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants).toContainEqual({
      identity: 'guest-1',
      userId: 'guest-user-1',
      isLocal: false,
      micOn: false,
      cameraOn: false,
      screenSharing: false,
      screenShareAudioOn: false,
      isSpeaking: false,
      handRaised: false,
    });
    await session.leave();
  });

  it('shows the roster user for a joined hint whose payload names another user', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'victim-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    const snapshot = session.getSnapshot();
    expect(snapshot.participants).toContainEqual(
      expect.objectContaining({ identity: 'guest-1', userId: 'guest-user-1', isLocal: false })
    );
    expect(snapshot.participants.some((p) => p.userId === 'victim-user-1')).toBe(false);
    await session.leave();
  });

  it('adds no row for a joined hint from an identity outside the roster', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'stranger-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'stranger-1'
    );
    const snapshot = session.getSnapshot();
    expect(snapshot.participants).toHaveLength(1);
    expect(snapshot.participants[0].isLocal).toBe(true);
    await session.leave();
  });

  it('does not turn the named user Connected when a hint names someone already in the room', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: baseOptions.userId }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    const entries = session.getSnapshot().participants.filter((p) => p.userId === baseOptions.userId);
    expect(entries).toHaveLength(1);
    expect(entries[0].isLocal).toBe(true);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.userId
    ).toBe('guest-user-1');
    await session.leave();
  });

  it('accepts a dropped joined hint once the roster lookup learns the sender', async () => {
    const liveRoster = new Map<string, string>();
    const session = await createLiveKitAdapter().connect({
      ...baseOptions,
      resolveParticipant: (identity: string): string | null => liveRoster.get(identity) ?? null,
    });
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(false);
    liveRoster.set('guest-1', 'guest-user-1');
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants).toContainEqual(
      expect.objectContaining({ identity: 'guest-1', userId: 'guest-user-1', isLocal: false })
    );
    await session.leave();
  });

  it('drops a left hint from an identity outside the roster', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'left' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'stranger-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    await session.leave();
  });

  it('renders only one row when two hints claim the same absent userId', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'guest-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'guest-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-2'
    );
    const matches = session.getSnapshot().participants.filter((p) => p.userId === 'guest-user-1');
    expect(matches).toHaveLength(1);
    expect(matches[0].identity).toBe('guest-1');
    await session.leave();
  });

  it('has exactly one entry after the real ParticipantConnected arrives', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'guest-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    const guest = new FakeParticipant('guest-1', JSON.stringify({ userId: 'guest-user-1' }));
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    const matches = session.getSnapshot().participants.filter((p) => p.identity === 'guest-1');
    expect(matches).toHaveLength(1);
    expect(matches[0].userId).toBe('guest-user-1');
    await session.leave();
  });

  it('removes a connected remote on a left packet before ParticipantDisconnected', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = new FakeParticipant('guest-1', JSON.stringify({ userId: 'guest-user-1' }));
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'left' }),
      guest,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(false);
    await session.leave();
  });

  it('shows a rejoined guest again when ParticipantConnected clears a stale left hint', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = new FakeParticipant('guest-1', JSON.stringify({ userId: 'guest-user-1' }));
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'left' }),
      guest,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(false);
    // The guest rejoins under the same identity but the joined packet is lost.
    room.emit(RoomEvent.ParticipantConnected, guest);
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    await session.leave();
  });

  it('publishes joined on connect before enabling the microphone', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const joined = room.localParticipant.publishedData.filter((d) => d.options.topic === MEDIA_TOPICS.presence);
    expect(joined).toHaveLength(1);
    expect(joined[0].options.reliable).toBe(true);
    const sent = JSON.parse(decoder.decode(joined[0].payload)) as Record<string, unknown>;
    expect(sent).toEqual({ state: 'joined' });
    expect('userId' in sent).toBe(false);
    expect(room.events.indexOf(`publishData:${MEDIA_TOPICS.presence}`)).toBeLessThan(
      room.events.indexOf('setMicrophoneEnabled')
    );
    await session.leave();
  });

  it('publishes left before disconnect on leave', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const before = room.localParticipant.publishedData.length;
    await session.leave();
    const sent = room.localParticipant.publishedData.slice(before);
    const left = sent.filter((d) => d.options.topic === MEDIA_TOPICS.presence);
    expect(left).toHaveLength(1);
    expect(JSON.parse(decoder.decode(left[0].payload))).toEqual({ state: 'left' });
    const publishIdx = room.events.lastIndexOf(`publishData:${MEDIA_TOPICS.presence}`);
    expect(publishIdx).toBeLessThan(room.events.indexOf('disconnect'));
  });

  it('waits for the flush after publishData resolves before disconnecting on leave', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    jest.useFakeTimers();
    try {
      const leaving = session.leave();
      await flushMicrotasks();
      expect(room.disconnectCalls).toBe(0);
      jest.advanceTimersByTime(149);
      await flushMicrotasks();
      expect(room.disconnectCalls).toBe(0);
      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(room.disconnectCalls).toBe(1);
      jest.useRealTimers();
      await leaving;
    } finally {
      jest.useRealTimers();
    }
  });

  it('disconnects after the goodbye budget when publishData never resolves', async () => {
    const original = FakeLocalParticipant.prototype.publishData;
    FakeLocalParticipant.prototype.publishData = () => new Promise<void>(() => {});
    try {
      const session = await createLiveKitAdapter().connect(baseOptions);
      const room = FakeRoom.lastInstance!;
      jest.useFakeTimers();
      const leaving = session.leave();
      await flushMicrotasks();
      expect(room.disconnectCalls).toBe(0);
      jest.advanceTimersByTime(449);
      await flushMicrotasks();
      expect(room.disconnectCalls).toBe(0);
      jest.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(room.disconnectCalls).toBe(1);
      jest.useRealTimers();
      await leaving;
    } finally {
      FakeLocalParticipant.prototype.publishData = original;
      jest.useRealTimers();
    }
  });

  it('disconnects on leave when publishData rejects', async () => {
    const original = FakeLocalParticipant.prototype.publishData;
    FakeLocalParticipant.prototype.publishData = async () => {
      throw new Error('data channel closed');
    };
    try {
      const session = await createLiveKitAdapter().connect(baseOptions);
      const room = FakeRoom.lastInstance!;
      await session.leave();
      expect(room.disconnectCalls).toBe(1);
    } finally {
      FakeLocalParticipant.prototype.publishData = original;
    }
  });

  it('ignores a presence packet claiming the local identity', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'someone-else' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'alex-morgan'
    );
    const matches = session.getSnapshot().participants.filter((p) => p.identity === 'alex-morgan');
    expect(matches).toHaveLength(1);
    expect(matches[0].isLocal).toBe(true);
    expect(matches[0].userId).toBe(baseOptions.userId);
    await session.leave();
  });

  it('clears announced hints when the room disconnects', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'guest-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    room.emit(RoomEvent.Disconnected, DisconnectReason.CLIENT_INITIATED);
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(false);
    await session.leave();
  });

  it('drops an announced hint after the ttl', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(
      RoomEvent.DataReceived,
      presencePayload({ state: 'joined', userId: 'guest-user-1' }),
      undefined,
      undefined,
      MEDIA_TOPICS.presence,
      undefined,
      'guest-1'
    );
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(true);
    jest.advanceTimersByTime(PRESENCE_TTL_MS);
    expect(session.getSnapshot().participants.some((p) => p.identity === 'guest-1')).toBe(false);
    // leave() pauses on a real timer so the goodbye packet can flush.
    jest.useRealTimers();
    await session.leave();
  });
});

describe('a raised hand and a person who joins', () => {
  const handSends = (room: FakeRoom) =>
    room.localParticipant.publishedData
      .filter((d) => d.options.topic === MEDIA_TOPICS.hand)
      .map((d) => ({ body: JSON.parse(decoder.decode(d.payload)) as unknown, to: d.options.destinationIdentities }));
  const ask = (room: FakeRoom, participant: FakeParticipant | undefined, from: string): void =>
    room.emit(RoomEvent.DataReceived, presencePayload({ ask: true }), participant, undefined, MEDIA_TOPICS.hand, undefined, from);
  const raiseFrom = (room: FakeRoom, guest: FakeParticipant): void =>
    room.emit(RoomEvent.DataReceived, presencePayload({ raised: true }), guest, undefined, MEDIA_TOPICS.hand);
  const addPeer = (room: FakeRoom, identity: string): FakeParticipant => {
    const peer = new FakeParticipant(identity);
    room.remoteParticipants.set(peer.identity, peer);
    room.emit(RoomEvent.ParticipantConnected, peer);
    return peer;
  };
  const reconnectRoom = (room: FakeRoom): void => room.emit(RoomEvent.Reconnected);

  it('asks the room who has a hand up once it has connected', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    expect(handSends(FakeRoom.lastInstance!)).toEqual([{ body: { ask: true }, to: undefined }]);
    await session.leave();
  });

  // A reload the server heard no leave for: the new session keeps the identity, so no join event fires here.
  it('answers the ask of a joiner it already knows, with no join event for the new session', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = new FakeParticipant('guest-1');
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    await session.setHandRaised(true);
    const before = handSends(room).length;
    ask(room, guest, 'guest-1');
    expect(handSends(room).slice(before)).toEqual([{ body: { raised: true }, to: ['guest-1'] }]);
    await session.leave();
  });

  it('answers an ask from someone not listed yet, and only while its own hand is up', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const connected = handSends(room).length;
    ask(room, undefined, 'guest-2');
    expect(handSends(room)).toHaveLength(connected);
    await session.setHandRaised(true);
    const before = handSends(room).length;
    ask(room, undefined, 'guest-2');
    expect(handSends(room).slice(before)).toEqual([{ body: { raised: true }, to: ['guest-2'] }]);
    await session.leave();
  });

  // A page asks right after its own connect, when its hand is down: the hand of its earlier session must go.
  it('takes the hand of a person down when that person asks, and shows a hand raised after the ask', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = new FakeParticipant('guest-1');
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    const raise = (): void =>
      room.emit(RoomEvent.DataReceived, presencePayload({ raised: true }), guest, undefined, MEDIA_TOPICS.hand);
    const guestHand = () => session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised;
    raise();
    expect(guestHand()).toBe(true);
    ask(room, guest, 'guest-1');
    expect(guestHand()).toBe(false);
    raise();
    expect(guestHand()).toBe(true);
    await session.leave();
  });

  it('keeps an answer that arrives before its sender is listed', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.DataReceived, presencePayload({ raised: true }), undefined, undefined, MEDIA_TOPICS.hand, undefined, 'guest-1');
    const guest = new FakeParticipant('guest-1');
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised).toBe(true);
    await session.leave();
  });

  // A second tab of the same person, or a recorder: neither may lower a hand here or get an answer.
  it('ignores an ask from its own identity and from a recorder', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    await session.setHandRaised(true);
    const before = handSends(room).length;
    ask(room, undefined, baseOptions.identity);
    ask(room, undefined, 'EG_recorder');
    expect(handSends(room)).toHaveLength(before);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.handRaised).toBe(true);
    await session.leave();
  });

  it('ignores a message on the hand topic that is not JSON', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = new FakeParticipant('guest-1');
    room.remoteParticipants.set(guest.identity, guest);
    room.emit(RoomEvent.ParticipantConnected, guest);
    room.emit(RoomEvent.DataReceived, presencePayload({ raised: true }), guest, undefined, MEDIA_TOPICS.hand);
    await session.setHandRaised(true);
    const before = handSends(room).length;
    let notified = 0;
    session.subscribe(() => notified++);
    const broken = new TextEncoder().encode('{"ask":');
    expect(() => room.emit(RoomEvent.DataReceived, broken, guest, undefined, MEDIA_TOPICS.hand, undefined, 'guest-1')).not.toThrow();
    expect(notified).toBe(0);
    expect(handSends(room)).toHaveLength(before);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised).toBe(true);
    await session.leave();
  });

  it('resyncs remote hands on a reconnect: raised while away shows, lowered while away goes', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const peerA = addPeer(room, 'peer-a');
    const peerB = addPeer(room, 'peer-b');
    const peerC = addPeer(room, 'peer-c');
    raiseFrom(room, peerB);
    raiseFrom(room, peerC);
    const hand = (identity: string): boolean | undefined =>
      session.getSnapshot().participants.find((p) => p.identity === identity)?.handRaised;
    expect([hand('peer-a'), hand('peer-b'), hand('peer-c')]).toEqual([false, true, true]);
    const before = handSends(room).length;
    reconnectRoom(room);
    // Own hand down: one plain ask, and every remote hand forgotten until it answers.
    expect(handSends(room).slice(before)).toEqual([{ body: { ask: true }, to: undefined }]);
    expect([hand('peer-a'), hand('peer-b'), hand('peer-c'), hand(baseOptions.identity)]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    // While away A raised and B lowered, C stayed up. Only A and C answer the ask.
    raiseFrom(room, peerA);
    raiseFrom(room, peerC);
    expect([hand('peer-a'), hand('peer-b'), hand('peer-c')]).toEqual([true, false, true]);
    await session.leave();
  });

  it('keeps an own raised hand across a reconnect, announced with the ask and again after it', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = addPeer(room, 'guest-1');
    raiseFrom(room, guest);
    await session.setHandRaised(true);
    const hand = (identity: string): boolean | undefined =>
      session.getSnapshot().participants.find((p) => p.identity === identity)?.handRaised;
    const before = handSends(room).length;
    reconnectRoom(room);
    expect(handSends(room).slice(before)).toEqual([
      { body: { ask: true, raised: true }, to: undefined },
      { body: { raised: true }, to: undefined },
    ]);
    expect([hand(baseOptions.identity), hand('guest-1')]).toEqual([true, false]);
    raiseFrom(room, guest);
    expect([hand(baseOptions.identity), hand('guest-1')]).toEqual([true, true]);
    await session.leave();
  });

  it('still answers and applies hand messages right after a reconnect', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const guest = addPeer(room, 'guest-1');
    await session.setHandRaised(true);
    reconnectRoom(room);
    expect(session.getSnapshot().reconnectEpoch).toBe(1);
    const before = handSends(room).length;
    ask(room, guest, 'guest-1');
    expect(handSends(room).slice(before)).toEqual([{ body: { raised: true }, to: ['guest-1'] }]);
    raiseFrom(room, guest);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised).toBe(true);
    room.emit(RoomEvent.DataReceived, presencePayload({ raised: false }), guest, undefined, MEDIA_TOPICS.hand);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised).toBe(false);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.handRaised).toBe(true);
    await session.leave();
  });

  it('keeps a hand answered during a reconnect decision once the decision lands', async () => {
    const session = await createLiveKitAdapter().connect({ ...baseOptions, isRecordingConsented: () => false });
    const room = FakeRoom.lastInstance!;
    const guest = addPeer(room, 'guest-1');
    await session.setHandRaised(true);
    reconnectRoom(room);
    // The decision is still running: its report has not landed yet.
    expect(session.getSnapshot().reconnectEpoch).toBe(0);
    raiseFrom(room, guest);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised).toBe(true);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
    expect(session.getSnapshot().reconnectEpoch).toBe(1);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'guest-1')?.handRaised).toBe(true);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.handRaised).toBe(true);
    await session.leave();
  });
});
