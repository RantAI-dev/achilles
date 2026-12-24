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

interface FakeTrack {
  attachCalls: unknown[];
  detachCalls: unknown[];
  attach(el: unknown): void;
  detach(el: unknown): void;
}

interface FakePublication {
  source: string;
  isMuted: boolean;
  track?: FakeTrack;
}

class FakeParticipant {
  identity: string;
  metadata?: string;
  kind: number = 0;
  hidden = false;
  permissions = { hidden: false, recorder: false };
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isScreenShareEnabled = false;
  isSpeaking = false;
  publications = new Map<string, FakePublication>();

  constructor(identity: string, metadata?: string) {
    this.identity = identity;
    this.metadata = metadata;
  }

  getTrackPublication(source: string): FakePublication | undefined {
    return this.publications.get(source);
  }
}

class FakeLocalParticipant extends FakeParticipant {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  screenCalls: boolean[] = [];
  screenCallArgs: unknown[][] = [];
  publishedData: Array<{ payload: Uint8Array; options: Record<string, unknown> }> = [];

  async setMicrophoneEnabled(enabled: boolean): Promise<undefined> {
    this.micCalls.push(enabled);
    this.isMicrophoneEnabled = enabled;
    return undefined;
  }

  async setCameraEnabled(enabled: boolean): Promise<undefined> {
    this.camCalls.push(enabled);
    this.isCameraEnabled = enabled;
    return undefined;
  }

  async setScreenShareEnabled(enabled: boolean, ...rest: unknown[]): Promise<undefined> {
    this.screenCalls.push(enabled);
    this.screenCallArgs.push([enabled, ...rest]);
    this.isScreenShareEnabled = enabled;
    return undefined;
  }

  async publishData(payload: Uint8Array, options: Record<string, unknown> = {}): Promise<void> {
    this.publishedData.push({ payload, options });
  }
}

class FakeRoom {
  static lastInstance: FakeRoom | null = null;

  state: string = ConnectionState.Disconnected;
  activeSpeakers: FakeParticipant[] = [];
  remoteParticipants = new Map<string, FakeParticipant>();
  localParticipant = new FakeLocalParticipant('alex-morgan');
  connectCalls: Array<{ serverUrl: string; token: string }> = [];
  disconnectCalls = 0;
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

  static devices: Array<{ deviceId: string; label: string; kind: string }> = [];

  static async getLocalDevices(kind?: string): Promise<Array<{ deviceId: string; label: string; kind: string }>> {
    return FakeRoom.devices.filter((d) => d.kind === kind);
  }

  activeDevices = new Map<string, string>();
  switchResult = true;

  getActiveDevice(kind: string): string | undefined {
    return this.activeDevices.get(kind);
  }

  async switchActiveDevice(kind: string, deviceId: string): Promise<boolean> {
    if (!this.switchResult) return false;
    this.activeDevices.set(kind, deviceId);
    return true;
  }

  async connect(serverUrl: string, token: string): Promise<void> {
    this.connectCalls.push({ serverUrl, token });
    this.state = ConnectionState.Connected;
  }

  async disconnect(): Promise<void> {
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
  VideoQuality: { LOW: 0, HIGH: 2 },
  AudioPresets: { musicStereo: MUSIC_STEREO },
}));

const { createLiveKitAdapter } = await import('../livekitSession');

const baseOptions = {
  serverUrl: 'wss://livekit.achilles.local',
  token: 'jwt-token-1',
  identity: 'alex-morgan',
  userId: '94bcde57-5863-5a56-8dac-48bc39c90cef',
  meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01',
  micOn: true,
  cameraOn: false,
};

describe('createLiveKitAdapter device members', () => {
  beforeEach(() => {
    FakeRoom.devices = [
      { deviceId: 'default', label: 'Default', kind: 'audioinput' },
      { deviceId: 'mic-built-in', label: 'Built-in microphone', kind: 'audioinput' },
      { deviceId: 'mic-usb', label: '', kind: 'audioinput' },
      { deviceId: 'cam-1', label: 'Webcam', kind: 'videoinput' },
    ];
  });

  afterEach(() => {
    FakeRoom.devices = [];
  });

  it('lists the audio inputs without the default alias and names an unnamed one', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    expect(await session.listDevices?.('audioinput')).toEqual([
      { deviceId: 'mic-built-in', label: 'Built-in microphone' },
      { deviceId: 'mic-usb', label: 'Microphone 2' },
    ]);
    await session.leave();
  });

  it('reports the active device and switches it through the room', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.activeDevices.set('videoinput', 'cam-1');
    expect(session.getActiveDevice?.('videoinput')).toBe('cam-1');
    await session.switchDevice?.('audioinput', 'mic-usb');
    expect(session.getActiveDevice?.('audioinput')).toBe('mic-usb');
    await session.leave();
  });

  it('turns a false result from switchActiveDevice into a thrown error', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    FakeRoom.lastInstance!.switchResult = false;
    await expect(session.switchDevice?.('audioinput', 'mic-usb')).rejects.toThrow('Could not change the device');
    await session.leave();
  });
});

describe('createLiveKitAdapter', () => {
  beforeEach(() => {
    FakeRoom.lastInstance = null;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('connects with adaptiveStream and dynacast and enables tracks per options', async () => {
    const adapter = createLiveKitAdapter();
    const session = await adapter.connect(baseOptions);
    const room = FakeRoom.lastInstance!;

    expect(room.options).toEqual({
      adaptiveStream: true,
      dynacast: true,
      disconnectOnPageLeave: false,
      publishDefaults: { videoCodec: 'vp8' },
    });
    expect(room.connectCalls).toEqual([
      { serverUrl: baseOptions.serverUrl, token: baseOptions.token },
    ]);
    expect(room.localParticipant.micCalls).toEqual([true]);
    expect(room.localParticipant.camCalls).toEqual([false]);

    const snap = session.getSnapshot();
    expect(snap.connection).toBe('connected');
    expect(snap.participants).toHaveLength(1);
    expect(snap.participants[0]).toMatchObject({
      identity: 'alex-morgan',
      userId: baseOptions.userId,
      isLocal: true,
      micOn: true,
      cameraOn: false,
    });

    await session.leave();
  });

  it('publishes video as VP8 only', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    expect(FakeRoom.lastInstance!.options).toMatchObject({ publishDefaults: { videoCodec: 'vp8' } });
    await session.leave();
  });

  it('stays in the room with a refused device turned off', async () => {
    const originalMic = FakeLocalParticipant.prototype.setMicrophoneEnabled;
    const originalCam = FakeLocalParticipant.prototype.setCameraEnabled;
    FakeLocalParticipant.prototype.setMicrophoneEnabled = async () => {
      throw new Error('NotAllowedError');
    };
    FakeLocalParticipant.prototype.setCameraEnabled = async () => {
      throw new Error('NotFoundError');
    };
    try {
      const session = await createLiveKitAdapter().connect({ ...baseOptions, micOn: true, cameraOn: true });
      expect(FakeRoom.lastInstance!.disconnectCalls).toBe(0);
      expect(session.getSnapshot().connection).toBe('connected');
      expect(session.getSnapshot().participants[0]).toMatchObject({ isLocal: true, micOn: false, cameraOn: false });
      await session.leave();
    } finally {
      FakeLocalParticipant.prototype.setMicrophoneEnabled = originalMic;
      FakeLocalParticipant.prototype.setCameraEnabled = originalCam;
    }
  });

  it('sets mutedByHost on server-side TrackMuted and clears it on setMicrophone(true)', async () => {
    const adapter = createLiveKitAdapter();
    const session = await adapter.connect(baseOptions);
    const room = FakeRoom.lastInstance!;

    // Local toggle should not mark mutedByHost
    await session.setMicrophone(false);
    room.emit(
      RoomEvent.TrackMuted,
      { source: Track.Source.Microphone, isMuted: true },
      room.localParticipant
    );
    expect(session.getSnapshot().mutedByHost).toBe(false);

    // Re-enable mic, then simulate server-side TrackMuted without local toggle
    await session.setMicrophone(true);
    room.localParticipant.isMicrophoneEnabled = false;
    room.emit(
      RoomEvent.TrackMuted,
      { source: Track.Source.Microphone, isMuted: true },
      room.localParticipant
    );
    expect(session.getSnapshot().mutedByHost).toBe(true);

    // Turning mic back on clears mutedByHost
    await session.setMicrophone(true);
    expect(session.getSnapshot().mutedByHost).toBe(false);

    await session.leave();
  });

  it('maps PARTICIPANT_REMOVED to removed and ROOM_DELETED to room_closed', async () => {
    const adapter = createLiveKitAdapter();
    const s1 = await adapter.connect(baseOptions);
    const r1 = FakeRoom.lastInstance!;
    r1.emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
    expect(s1.getSnapshot().connection).toBe('disconnected');
    expect(s1.getSnapshot().disconnectReason).toBe('removed');

    const s2 = await adapter.connect(baseOptions);
    const r2 = FakeRoom.lastInstance!;
    r2.emit(RoomEvent.Disconnected, DisconnectReason.ROOM_DELETED);
    expect(s2.getSnapshot().connection).toBe('disconnected');
    expect(s2.getSnapshot().disconnectReason).toBe('room_closed');
  });

  it('handles raise hand messages and re-sends local raised hand to newly connected participants', async () => {
    const adapter = createLiveKitAdapter();
    const session = await adapter.connect(baseOptions);
    const room = FakeRoom.lastInstance!;

    const jordan = new FakeParticipant('jordan-lee', JSON.stringify({ userId: 'bbe2cf7c-1' }));
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);

    // Remote hand raise via DataReceived
    const encoder = new TextEncoder();
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ raised: true })),
      jordan,
      undefined,
      MEDIA_TOPICS.hand
    );
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.handRaised).toBe(
      true
    );

    // Local hand raise is published and re-sent when another participant joins
    await session.setHandRaised(true);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.handRaised).toBe(true);

    const samira = new FakeParticipant('samira-patel');
    room.remoteParticipants.set(samira.identity, samira);
    room.emit(RoomEvent.ParticipantConnected, samira);

    const resent = room.localParticipant.publishedData.filter(
      (d) =>
        d.options.topic === MEDIA_TOPICS.hand &&
        Array.isArray(d.options.destinationIdentities) &&
        d.options.destinationIdentities.includes('samira-patel')
    );
    expect(resent).toHaveLength(1);
    expect(JSON.parse(new TextDecoder().decode(resent[0].payload))).toEqual({ raised: true });

    // Reconnected also re-sends raised hand to the room
    const beforeReconnect = room.localParticipant.publishedData.length;
    room.emit(RoomEvent.Reconnected);
    const afterReconnect = room.localParticipant.publishedData.slice(beforeReconnect);
    expect(
      afterReconnect.some(
        (d) =>
          d.options.topic === MEDIA_TOPICS.hand &&
          JSON.parse(new TextDecoder().decode(d.payload)).raised === true
      )
    ).toBe(true);

    // Null participant and invalid JSON are ignored without throwing
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ raised: false })),
      undefined,
      undefined,
      MEDIA_TOPICS.hand
    );
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode('not-json'),
      jordan,
      undefined,
      MEDIA_TOPICS.reaction
    );

    await session.leave();
  });

  it('drops reactions outside MEETING_REACTIONS and expires valid reactions after 4 s', async () => {
    jest.useFakeTimers();
    const adapter = createLiveKitAdapter();
    const session = await adapter.connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);

    const encoder = new TextEncoder();
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ reaction: '🚀' })),
      jordan,
      undefined,
      MEDIA_TOPICS.reaction
    );
    expect(session.getSnapshot().reactions).toHaveLength(0);

    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ reaction: '👍' })),
      jordan,
      undefined,
      MEDIA_TOPICS.reaction
    );
    expect(session.getSnapshot().reactions).toHaveLength(1);
    expect(session.getSnapshot().reactions[0].reaction).toBe('👍');

    jest.advanceTimersByTime(4000);
    expect(session.getSnapshot().reactions).toHaveLength(0);

    // leave() pauses on a real timer so the goodbye packet can flush.
    jest.useRealTimers();
    await session.leave();
  });

  it('attaches and detaches a participant track onto a media element', async () => {
    const adapter = createLiveKitAdapter();
    const session = await adapter.connect(baseOptions);
    const room = FakeRoom.lastInstance!;

    const fakeTrack: FakeTrack = {
      attachCalls: [],
      detachCalls: [],
      attach(el) {
        this.attachCalls.push(el);
      },
      detach(el) {
        this.detachCalls.push(el);
      },
    };
    const jordan = new FakeParticipant('jordan-lee');
    jordan.publications.set(Track.Source.Camera, {
      source: Track.Source.Camera,
      isMuted: false,
      track: fakeTrack,
    });
    room.remoteParticipants.set(jordan.identity, jordan);

    const fakeElement = {} as HTMLMediaElement;
    const detach = session.attach('jordan-lee', 'camera', fakeElement);
    expect(fakeTrack.attachCalls).toEqual([fakeElement]);
    detach();
    expect(fakeTrack.detachCalls).toEqual([fakeElement]);

    await session.leave();
  });

  it('attaches a remote camera that is subscribed after its tile asked for it', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);

    const element = {} as HTMLMediaElement;
    const detach = session.attach('jordan-lee', 'camera', element);

    const camera: FakeTrack = {
      attachCalls: [],
      detachCalls: [],
      attach(el) {
        this.attachCalls.push(el);
      },
      detach(el) {
        this.detachCalls.push(el);
      },
    };
    jordan.publications.set(Track.Source.Camera, { source: Track.Source.Camera, isMuted: false, track: camera });
    room.emit(RoomEvent.TrackSubscribed, camera, jordan.publications.get(Track.Source.Camera), jordan);
    expect(camera.attachCalls).toEqual([element]);

    room.emit(RoomEvent.TrackSubscribed, camera, jordan.publications.get(Track.Source.Camera), jordan);
    expect(camera.attachCalls).toHaveLength(1);
    detach();
    expect(camera.detachCalls).toEqual([element]);
    await session.leave();
  });
});

describe('createLiveKitAdapter screen share sound and connection quality', () => {
  beforeEach(() => {
    FakeRoom.lastInstance = null;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function fakeTrack(): FakeTrack {
    return {
      attachCalls: [],
      detachCalls: [],
      attach(el) {
        this.attachCalls.push(el);
      },
      detach(el) {
        this.detachCalls.push(el);
      },
    };
  }

  it('starts the share with sound: stereo capture without processing, music publish', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;

    await session.setScreenShare(true);
    expect(room.localParticipant.screenCallArgs).toEqual([
      [
        true,
        {
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 2,
            restrictOwnAudio: true,
          },
          systemAudio: 'include',
          selfBrowserSurface: 'exclude',
        },
        { audioPreset: MUSIC_STEREO, dtx: false, red: false },
      ],
    ]);

    await session.setScreenShare(false);
    expect(room.localParticipant.screenCallArgs.at(-1)).toEqual([false]);
    await session.leave();
  });

  it('reports screenShareAudioOn only with a screen share audio track, and attaches it', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    const audio = fakeTrack();
    jordan.publications.set(Track.Source.ScreenShareAudio, {
      source: Track.Source.ScreenShareAudio,
      isMuted: false,
      track: audio,
    });
    jordan.isScreenShareEnabled = true;
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);

    const state = session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee');
    expect(state?.screenSharing).toBe(true);
    expect(state?.screenShareAudioOn).toBe(true);

    const element = {} as HTMLMediaElement;
    const detach = session.attach('jordan-lee', 'screen_share_audio', element);
    expect(audio.attachCalls).toEqual([element]);
    detach();
    expect(audio.detachCalls).toEqual([element]);

    room.localParticipant.publications.set(Track.Source.ScreenShare, {
      source: Track.Source.ScreenShare,
      isMuted: false,
      track: fakeTrack(),
    });
    room.emit(RoomEvent.LocalTrackPublished);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.screenShareAudioOn).toBe(false);
    await session.leave();
  });

  it('lights no speaking state from shared sound while the microphone is off', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    jordan.isSpeaking = true;
    jordan.publications.set(Track.Source.ScreenShareAudio, {
      source: Track.Source.ScreenShareAudio,
      isMuted: false,
      track: fakeTrack(),
    });
    room.remoteParticipants.set(jordan.identity, jordan);
    room.activeSpeakers = [jordan];
    room.emit(RoomEvent.ActiveSpeakersChanged);

    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.isSpeaking).toBe(false);

    jordan.isMicrophoneEnabled = true;
    room.emit(RoomEvent.ActiveSpeakersChanged);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.isSpeaking).toBe(true);
    await session.leave();
  });

  it('shows lost at once over the session and poor after 3 s', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);

    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBeUndefined();
    jest.advanceTimersByTime(3000);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBe('poor');

    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBe('lost');

    room.emit(RoomEvent.ConnectionQualityChanged, 'good', jordan);
    jest.advanceTimersByTime(5000);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBeUndefined();

    jest.useRealTimers();
    await session.leave();
  });

  it('shows your own lost connection at once', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', room.localParticipant);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    await session.leave();
  });

  it('gives a recorder no mark, by kind, hidden flag, permissions and EG_ identity', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const byKind = new FakeParticipant('rec-kind');
    byKind.kind = ParticipantKind.EGRESS;
    const byHidden = new FakeParticipant('rec-hidden');
    byHidden.hidden = true;
    const byPermissions = new FakeParticipant('rec-permissions');
    byPermissions.permissions = { hidden: false, recorder: true };
    const byIdentity = new FakeParticipant('EG_room-1');
    for (const recorder of [byKind, byHidden, byPermissions, byIdentity]) {
      room.remoteParticipants.set(recorder.identity, recorder);
      room.emit(RoomEvent.ParticipantConnected, recorder);
      room.emit(RoomEvent.ConnectionQualityChanged, 'lost', recorder);
    }
    for (const recorder of [byKind, byHidden, byPermissions, byIdentity]) {
      expect(
        session.getSnapshot().participants.find((p) => p.identity === recorder.identity)?.connectionQuality
      ).toBeUndefined();
    }
    await session.leave();
  });

  it('drops the mark when the person leaves and after a reconnect', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBe('lost');

    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBeUndefined();

    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', room.localParticipant);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    room.emit(RoomEvent.Reconnected);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    await session.leave();
  });

  it('ends quality timers on leave', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', jordan);
    jest.useRealTimers();
    await session.leave();
    jest.useFakeTimers();
    jest.advanceTimersByTime(10000);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBeUndefined();
    jest.useRealTimers();
  });

  it('drops the mark when the participant connects again, without a disconnect', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBe('lost');

    room.emit(RoomEvent.ParticipantConnected, jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBeUndefined();
    await session.leave();
  });

  it('emits no still-connected snapshot while disconnect clears the marks', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);

    const connections: string[] = [];
    const unsubscribe = session.subscribe(() => connections.push(session.getSnapshot().connection));
    room.emit(RoomEvent.Disconnected, DisconnectReason.ROOM_DELETED);
    unsubscribe();
    expect(connections.length).toBeGreaterThan(0);
    expect(connections.every((c) => c === 'disconnected')).toBe(true);
    expect(session.getSnapshot().disconnectReason).toBe('room_closed');
  });

  it('ignores a quality event that arrives after leave disposed the tracker', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);
    await session.leave();

    let calls = 0;
    session.subscribe(() => {
      calls += 1;
    });
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);
    expect(calls).toBe(0);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBeUndefined();
  });

  it('takes speaking from the active speakers when the participant flag is false', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    jordan.isMicrophoneEnabled = true;
    jordan.isSpeaking = false;
    room.remoteParticipants.set(jordan.identity, jordan);
    room.activeSpeakers = [jordan];
    room.emit(RoomEvent.ActiveSpeakersChanged);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.isSpeaking).toBe(true);

    room.activeSpeakers = [];
    room.emit(RoomEvent.ActiveSpeakersChanged);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.isSpeaking).toBe(false);
    await session.leave();
  });

  it('reports no shared-screen sound for a publication without a track', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    const publication: FakePublication = {
      source: Track.Source.ScreenShareAudio,
      isMuted: false,
      track: undefined,
    };
    jordan.publications.set(Track.Source.ScreenShareAudio, publication);
    jordan.isScreenShareEnabled = true;
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.screenShareAudioOn).toBe(
      false
    );

    publication.track = fakeTrack();
    room.emit(RoomEvent.TrackSubscribed, publication.track, publication, jordan);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.screenShareAudioOn).toBe(
      true
    );
    await session.leave();
  });

  it('drops shared-screen sound on TrackUnsubscribed and on local unpublish', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    const remotePublication: FakePublication = {
      source: Track.Source.ScreenShareAudio,
      isMuted: false,
      track: fakeTrack(),
    };
    jordan.publications.set(Track.Source.ScreenShareAudio, remotePublication);
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.screenShareAudioOn).toBe(
      true
    );

    remotePublication.track = undefined;
    room.emit(RoomEvent.TrackUnsubscribed, undefined, remotePublication, jordan);
    expect(session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.screenShareAudioOn).toBe(
      false
    );

    const localPublication: FakePublication = {
      source: Track.Source.ScreenShareAudio,
      isMuted: false,
      track: fakeTrack(),
    };
    room.localParticipant.publications.set(Track.Source.ScreenShareAudio, localPublication);
    room.emit(RoomEvent.LocalTrackPublished);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.screenShareAudioOn).toBe(true);

    localPublication.track = undefined;
    room.emit(RoomEvent.LocalTrackUnpublished);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.screenShareAudioOn).toBe(false);
    await session.leave();
  });

  it('marks your own connection lost while reconnecting, with no quality event', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    expect(session.getSnapshot().connection).toBe('reconnecting');
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    jest.advanceTimersByTime(10000);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    room.emit(RoomEvent.Reconnected);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    jest.useRealTimers();
    await session.leave();
  });

  it('marks your own connection lost on the reconnecting event and clears it once connected again', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.Reconnecting);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    await Promise.resolve();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    await session.leave();
  });

  it('shows no own lost mark for Connecting or a plain Connected', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connecting);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    await Promise.resolve();
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBeUndefined();
    await session.leave();
  });

  it('upgrades your own shown poor mark to lost while reconnecting', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.ConnectionQualityChanged, 'poor', room.localParticipant);
    jest.advanceTimersByTime(3000);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('poor');
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.SignalReconnecting);
    expect(session.getSnapshot().participants.find((p) => p.isLocal)?.connectionQuality).toBe('lost');
    jest.useRealTimers();
    await session.leave();
  });

  it('keeps a lost placeholder on stage when a remote drops abruptly', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    jordan.isMicrophoneEnabled = true;
    jordan.isCameraEnabled = true;
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);

    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);

    const held = session
      .getSnapshot()
      .participants.filter((p) => p.identity === 'jordan-lee');
    expect(held).toHaveLength(1);
    expect(held[0].connectionQuality).toBe('lost');
    expect(held[0].micOn).toBe(false);
    expect(held[0].cameraOn).toBe(false);
    expect(held[0].isLocal).toBe(false);
    jest.useRealTimers();
    await session.leave();
  });

  it('restores the person in place when they rejoin within the grace window, with no duplicate', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(1);

    jordan.isMicrophoneEnabled = true;
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);

    const back = session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee');
    expect(back).toHaveLength(1);
    expect(back[0].micOn).toBe(true);
    expect(back[0].connectionQuality).toBeUndefined();

    jest.advanceTimersByTime(60000);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(1);
    jest.useRealTimers();
    await session.leave();
  });

  it('removes the placeholder when the grace window expires without a rejoin', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);
    expect(
      session.getSnapshot().participants.find((p) => p.identity === 'jordan-lee')?.connectionQuality
    ).toBe('lost');

    jest.advanceTimersByTime(29999);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(1);
    jest.advanceTimersByTime(1);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
    jest.useRealTimers();
    await session.leave();
  });

  it('holds no placeholder when the person said goodbye before leaving', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);

    const encoder = new TextEncoder();
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ state: 'left' })),
      jordan,
      undefined,
      MEDIA_TOPICS.presence
    );
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
    await session.leave();
  });

  it('clears held placeholders on leave, so nothing resurfaces afterwards', async () => {
    jest.useFakeTimers();
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(1);

    jest.useRealTimers();
    await session.leave();
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
    jest.useFakeTimers();
    jest.advanceTimersByTime(60000);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
    jest.useRealTimers();
  });

  it('clears held placeholders when the room disconnects', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const jordan = new FakeParticipant('jordan-lee');
    room.remoteParticipants.set(jordan.identity, jordan);
    room.emit(RoomEvent.ParticipantConnected, jordan);
    room.remoteParticipants.delete(jordan.identity);
    room.emit(RoomEvent.ParticipantDisconnected, jordan);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(1);

    room.emit(RoomEvent.Disconnected, DisconnectReason.ROOM_DELETED);
    expect(session.getSnapshot().connection).toBe('disconnected');
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'jordan-lee')
    ).toHaveLength(0);
  });

  it('holds no placeholder for a recorder disconnecting', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const recorder = new FakeParticipant('EG_room-1');
    room.remoteParticipants.set(recorder.identity, recorder);
    room.emit(RoomEvent.ParticipantConnected, recorder);
    room.remoteParticipants.delete(recorder.identity);
    room.emit(RoomEvent.ParticipantDisconnected, recorder);
    expect(
      session.getSnapshot().participants.filter((p) => p.identity === 'EG_room-1')
    ).toHaveLength(0);
    await session.leave();
  });
});

describe('createLiveKitAdapter camera quality on a weak own link', () => {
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

  it('asks for low remote cameras when the own link is lost, and nothing more on leave', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const { remote, asked } = remoteWithCamera('jordan-lee');
    room.remoteParticipants.set(remote.identity, remote);

    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', room.localParticipant);
    expect(asked).toEqual([0]);

    await session.leave();
    expect(asked).toEqual([0]);
  });

  it('asks for low cameras again when the link is still poor after a reconnect', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    const { remote, asked } = remoteWithCamera('jordan-lee');
    room.remoteParticipants.set(remote.identity, remote);
    jest.useFakeTimers();
    try {
      Object.assign(room.localParticipant, { connectionQuality: 'poor' });
      room.emit(RoomEvent.ConnectionQualityChanged, 'poor', room.localParticipant);
      jest.advanceTimersByTime(3000);
      expect(asked).toEqual([0]);

      // The client's value did not change, so no quality event follows.
      room.emit(RoomEvent.Reconnected);
      jest.advanceTimersByTime(3000);

      expect(asked).toEqual([0, '1920x1080', 0]);
    } finally {
      jest.useRealTimers();
    }
    await session.leave();
  });

  it('asks for a low camera that arrives on a poor link, with no new quality report', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    room.emit(RoomEvent.ConnectionQualityChanged, 'lost', room.localParticipant);
    const { remote, asked } = remoteWithCamera('jordan-lee');
    room.remoteParticipants.set(remote.identity, remote);

    room.emit(RoomEvent.TrackSubscribed);

    expect(asked).toEqual([0]);
    await session.leave();
  });
});

describe('createLiveKitAdapter track order', () => {
  it('publishes a second video after the first is confirmed, in a joined room', async () => {
    const published: string[] = [];
    const publish = async (track: { id: string }) => { published.push(track.id); return { trackSid: track.id }; };
    Object.assign(FakeLocalParticipant.prototype, { publish });
    const session = await createLiveKitAdapter().connect(baseOptions);
    const participant = FakeRoom.lastInstance!.localParticipant as unknown as { publish(track: object): Promise<unknown> };
    for (const id of ['camera', 'screen']) void participant.publish({ id, kind: 'video', sender: {}, mediaStreamTrack: { id } });
    await Bun.sleep(20);
    expect(published).toEqual(['camera']);
    await session.leave();
    delete (FakeLocalParticipant.prototype as { publish?: unknown }).publish;
  });
});
