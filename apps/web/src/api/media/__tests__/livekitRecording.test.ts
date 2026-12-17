import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { MEDIA_TOPICS } from '../mediaSession';
import { disableLocalScreenShare, isRecorderParticipant } from '../livekitHelpers';

const RoomEvent = {
  Connected: 'connected',
  Reconnecting: 'reconnecting',
  SignalReconnecting: 'signalReconnecting',
  Reconnected: 'reconnected',
  Disconnected: 'disconnected',
  ConnectionStateChanged: 'connectionStateChanged',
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
  RecordingStatusChanged: 'recordingStatusChanged',
} as const;

const ConnectionState = {
  Disconnected: 'disconnected',
  Connecting: 'connecting',
  Connected: 'connected',
  Reconnecting: 'reconnecting',
  SignalReconnecting: 'signalReconnecting',
} as const;

const DisconnectReason = {
  CLIENT_INITIATED: 1,
  PARTICIPANT_REMOVED: 4,
  ROOM_DELETED: 5,
  SIGNAL_CLOSE: 9,
} as const;

const ParticipantKind = {
  STANDARD: 0,
  INGRESS: 1,
  EGRESS: 2,
  SIP: 3,
  AGENT: 4,
} as const;

const Track = {
  Source: {
    Camera: 'camera',
    Microphone: 'microphone',
    ScreenShare: 'screen_share',
    ScreenShareAudio: 'screen_share_audio',
  },
} as const;

const AudioPresets = {
  musicStereo: { maxBitrate: 64_000 },
} as const;

class FakeParticipant {
  identity: string;
  metadata?: string;
  kind?: number;
  permissions?: { hidden?: boolean };
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isScreenShareEnabled = false;
  isSpeaking = false;
  publications = new Map<string, { source: string; track?: unknown }>();

  constructor(
    identity: string,
    opts?: { metadata?: string; kind?: number; permissions?: { hidden?: boolean } }
  ) {
    this.identity = identity;
    this.metadata = opts?.metadata;
    this.kind = opts?.kind;
    this.permissions = opts?.permissions;
  }

  getTrackPublication(source: string) {
    return this.publications.get(source);
  }
}

class FakeLocalParticipant extends FakeParticipant {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  screenCalls: boolean[] = [];
  unpublishedTracks: Array<{ track: unknown; stopOnUnpublish?: boolean }> = [];
  publishedData: Array<{ payload: Uint8Array; options: Record<string, unknown> }> = [];
  throwOnMicDisable = false;

  async unpublishTrack(track: unknown, stopOnUnpublish?: boolean): Promise<undefined> {
    this.unpublishedTracks.push({ track, stopOnUnpublish });
    for (const [source, pub] of this.publications.entries()) {
      if (pub.track === track) {
        this.publications.delete(source);
      }
    }
    return undefined;
  }

  async setMicrophoneEnabled(enabled: boolean): Promise<undefined> {
    this.micCalls.push(enabled);
    if (!enabled && this.throwOnMicDisable) {
      throw new Error('mic disable failed');
    }
    this.isMicrophoneEnabled = enabled;
    return undefined;
  }

  async setCameraEnabled(enabled: boolean): Promise<undefined> {
    this.camCalls.push(enabled);
    this.isCameraEnabled = enabled;
    return undefined;
  }

  async setScreenShareEnabled(enabled: boolean): Promise<undefined> {
    this.screenCalls.push(enabled);
    this.isScreenShareEnabled = enabled;
    return undefined;
  }

  async publishData(payload: Uint8Array, options: Record<string, unknown> = {}): Promise<void> {
    this.publishedData.push({ payload, options });
  }
}

class FakeRoom {
  static lastInstance: FakeRoom | null = null;
  static nextIsRecording = false;

  state: string = ConnectionState.Disconnected;
  isRecording = false;
  activeSpeakers: FakeParticipant[] = [];
  remoteParticipants = new Map<string, FakeParticipant>();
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
    this.isRecording = FakeRoom.nextIsRecording;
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
  AudioPresets,
  DisconnectReason,
  ConnectionState,
  ParticipantKind,
}));

const { createLiveKitAdapter } = await import('../livekitSession');

const baseOptions = {
  serverUrl: 'wss://livekit.achilles.local',
  token: 'jwt-token-1',
  identity: 'alex-morgan',
  userId: 'user-alex',
  meetingId: 'meeting-1',
  micOn: true,
  cameraOn: true,
};

describe('isRecorderParticipant', () => {
  it('detects EGRESS kind, hidden permission, and EG_ identity without matching standard users', () => {
    expect(isRecorderParticipant({ ParticipantKind }, { identity: 'user-1', kind: 0 })).toBe(false);
    expect(isRecorderParticipant({}, { identity: 'user-1' })).toBe(false);
    expect(
      isRecorderParticipant({ ParticipantKind }, { identity: 'rec-1', kind: ParticipantKind.EGRESS })
    ).toBe(true);
    expect(
      isRecorderParticipant({ ParticipantKind }, { identity: 'hidden-1', permissions: { hidden: true } })
    ).toBe(true);
    expect(isRecorderParticipant({}, { identity: 'EG_abc123' })).toBe(true);
  });
});

describe('livekitSession recording support', () => {
  beforeEach(() => {
    FakeRoom.lastInstance = null;
    FakeRoom.nextIsRecording = false;
  });

  afterEach(() => {
    FakeRoom.nextIsRecording = false;
  });

  it('filters recorder participants from snapshot, hand sync, and data messages', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;

    await session.setHandRaised(true);
    const beforeDataCount = room.localParticipant.publishedData.length;

    const egressByKind = new FakeParticipant('recorder-1', { kind: ParticipantKind.EGRESS });
    const egressHidden = new FakeParticipant('recorder-2', { permissions: { hidden: true } });
    const egressPrefix = new FakeParticipant('EG_xyz');
    const jordan = new FakeParticipant('jordan-lee', { metadata: JSON.stringify({ userId: 'user-jordan' }) });

    for (const p of [egressByKind, egressHidden, egressPrefix, jordan]) {
      room.remoteParticipants.set(p.identity, p);
      room.emit(RoomEvent.ParticipantConnected, p);
    }

    const snap = session.getSnapshot();
    expect(snap.participants.map((p) => p.identity)).toEqual(['alex-morgan', 'jordan-lee']);

    // Hand state was re-sent only to Jordan, never to any recorder identity.
    const handDirects = room.localParticipant.publishedData
      .slice(beforeDataCount)
      .filter((d) => d.options.topic === MEDIA_TOPICS.hand);
    expect(handDirects).toHaveLength(1);
    expect(handDirects[0].options.destinationIdentities).toEqual(['jordan-lee']);

    // DataReceived from a recorder identity is ignored cleanly.
    const encoder = new TextEncoder();
    room.emit(
      RoomEvent.DataReceived,
      encoder.encode(JSON.stringify({ reaction: '👍' })),
      egressPrefix,
      undefined,
      MEDIA_TOPICS.reaction
    );
    expect(session.getSnapshot().reactions).toHaveLength(0);

    room.emit(RoomEvent.ParticipantDisconnected, egressByKind);
    expect(session.getSnapshot().participants.map((p) => p.identity)).toEqual([
      'alex-morgan',
      'jordan-lee',
    ]);

    await session.leave();
  });

  it('skips setMicrophoneEnabled and setCameraEnabled on connect when suppressAutoPublishIfRecording and room.isRecording', async () => {
    FakeRoom.nextIsRecording = true;
    const session = await createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
    });
    const room = FakeRoom.lastInstance!;

    expect(room.localParticipant.micCalls).toEqual([]);
    expect(room.localParticipant.camCalls).toEqual([]);
    expect(session.getSnapshot().isRecording).toBe(true);
    expect(session.getSnapshot().reconnectEpoch).toBe(0);
    expect(session.getSnapshot().participants[0]).toMatchObject({
      isLocal: true,
      micOn: false,
      cameraOn: false,
    });

    // Server TrackMuted while suppressed must not falsely set mutedByHost.
    room.emit(
      RoomEvent.TrackMuted,
      { source: Track.Source.Microphone, isMuted: true },
      room.localParticipant
    );
    expect(session.getSnapshot().mutedByHost).toBe(false);

    await session.leave();
  });

  it('tracks RecordingStatusChanged in snapshot', async () => {
    const session = await createLiveKitAdapter().connect(baseOptions);
    const room = FakeRoom.lastInstance!;
    expect(session.getSnapshot().isRecording).toBe(false);

    room.isRecording = true;
    room.emit(RoomEvent.RecordingStatusChanged, true);
    expect(session.getSnapshot().isRecording).toBe(true);

    room.isRecording = false;
    room.emit(RoomEvent.RecordingStatusChanged, false);
    expect(session.getSnapshot().isRecording).toBe(false);

    await session.leave();
  });

  it('disables mic, camera, and screen share on Reconnected into unconsented recording before bumping reconnectEpoch', async () => {
    let consented = false;
    const session = await createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
      isRecordingConsented: () => consented,
    });
    const room = FakeRoom.lastInstance!;
    await session.setScreenShare(true);
    room.localParticipant.micCalls.length = 0;
    room.localParticipant.camCalls.length = 0;
    room.localParticipant.screenCalls.length = 0;

    // Even if mic disable rejects, camera and screen share must still be disabled.
    room.localParticipant.throwOnMicDisable = true;

    const epochsSeenOnDisable: number[] = [];
    const origSetCam = room.localParticipant.setCameraEnabled.bind(room.localParticipant);
    room.localParticipant.setCameraEnabled = async (enabled: boolean) => {
      epochsSeenOnDisable.push(session.getSnapshot().reconnectEpoch ?? -1);
      return origSetCam(enabled);
    };

    room.isRecording = true;
    room.emit(RoomEvent.Reconnected);

    await new Promise((r) => setTimeout(r, 10));
    expect(room.localParticipant.micCalls).toEqual([false]);
    expect(room.localParticipant.camCalls).toEqual([false]);
    expect(room.localParticipant.screenCalls).toEqual([false]);
    expect(epochsSeenOnDisable).toEqual([0]);
    expect(session.getSnapshot().isRecording).toBe(true);
    expect(session.getSnapshot().reconnectEpoch).toBe(1);
    expect(session.getSnapshot().mutedByHost).toBe(false);

    // When consented, Reconnected leaves tracks untouched and increments reconnectEpoch.
    consented = true;
    await session.setMicrophone(true);
    room.localParticipant.micCalls.length = 0;
    room.localParticipant.camCalls.length = 0;
    room.localParticipant.screenCalls.length = 0;
    room.emit(RoomEvent.Reconnected);
    expect(room.localParticipant.micCalls).toEqual([]);
    expect(room.localParticipant.camCalls).toEqual([]);
    expect(room.localParticipant.screenCalls).toEqual([]);
    expect(session.getSnapshot().reconnectEpoch).toBe(2);

    await session.leave();
  });

  it('allows auto-publish on connect when isRecordingConsented(true) returns true, and suppresses when isRecordingConsented(false) returns false', async () => {
    FakeRoom.nextIsRecording = true;
    const consentedSession = await createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
      isRecordingConsented: ((roomRec?: boolean) => Boolean(roomRec)) as () => boolean,
    });
    const consentedRoom = FakeRoom.lastInstance!;
    expect(consentedRoom.localParticipant.micCalls).toEqual([true]);
    expect(consentedRoom.localParticipant.camCalls).toEqual([true]);
    await consentedSession.leave();

    FakeRoom.nextIsRecording = false;
    const wsStartingSession = await createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
      isRecordingConsented: (() => false) as () => boolean,
    });
    const wsStartingRoom = FakeRoom.lastInstance!;
    expect(wsStartingRoom.localParticipant.micCalls).toEqual([]);
    expect(wsStartingRoom.localParticipant.camCalls).toEqual([]);
    await wsStartingSession.leave();
  });

  it('aborts device enablement and disables mic, camera, and screen share if recording starts mid-connect', async () => {
    const sessionPromise = createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
    });
    // Wait until room is instantiated and setMicrophoneEnabled is in flight, then flip RecordingStatusChanged.
    let consented = true;
    const sessionPromise2 = createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
      isRecordingConsented: (() => consented) as () => boolean,
    });
    await sessionPromise;
    const room = FakeRoom.lastInstance!;
    room.localParticipant.isScreenShareEnabled = true;
    // Re-test with an async setMicrophoneEnabled hook via RoomEvent.RecordingStatusChanged during connect.
    const origConnect = FakeRoom.prototype.connect;
    FakeRoom.prototype.connect = async function () {
      await origConnect.call(this);
      const origMic = this.localParticipant.setMicrophoneEnabled.bind(this.localParticipant);
      this.localParticipant.setMicrophoneEnabled = async (enabled: boolean) => {
        await origMic(enabled);
        if (enabled) {
          this.isRecording = true;
          this.emit(RoomEvent.RecordingStatusChanged, true);
        }
      };
    };
    try {
      await sessionPromise2;
      const midConnectSession = await createLiveKitAdapter().connect({
        ...baseOptions,
        suppressAutoPublishIfRecording: true,
      });
      const r2 = FakeRoom.lastInstance!;
      expect(r2.localParticipant.camCalls).toEqual([false]);
      expect(r2.localParticipant.micCalls).toEqual([true, false]);
      expect(r2.localParticipant.screenCalls).toEqual([false]);
      expect(midConnectSession.getSnapshot().participants[0]).toMatchObject({
        micOn: false,
        cameraOn: false,
        screenSharing: false,
      });
      await midConnectSession.leave();
    } finally {
      FakeRoom.prototype.connect = origConnect;
    }

    // Also test flipping unconsented AFTER setCameraEnabled finishes.
    consented = true;
    const origConnect2 = FakeRoom.prototype.connect;
    FakeRoom.prototype.connect = async function () {
      await origConnect2.call(this);
      const origCam = this.localParticipant.setCameraEnabled.bind(this.localParticipant);
      this.localParticipant.setCameraEnabled = async (enabled: boolean) => {
        await origCam(enabled);
        if (enabled) consented = false;
      };
    };
    try {
      const postCamSession = await createLiveKitAdapter().connect({
        ...baseOptions,
        suppressAutoPublishIfRecording: true,
        isRecordingConsented: (() => consented) as () => boolean,
      });
      const r3 = FakeRoom.lastInstance!;
      expect(r3.localParticipant.micCalls).toEqual([true, false]);
      expect(r3.localParticipant.camCalls).toEqual([true, false]);
      expect(r3.localParticipant.screenCalls).toEqual([false]);
      await postCamSession.leave();
    } finally {
      FakeRoom.prototype.connect = origConnect2;
    }
  });

  it('disables tracks on reconnect into recording when suppressAutoPublishIfRecording is true and isRecordingConsented is omitted, including ConnectionStateChanged restart', async () => {
    const session = await createLiveKitAdapter().connect({
      ...baseOptions,
      suppressAutoPublishIfRecording: true,
    });
    const room = FakeRoom.lastInstance!;
    await session.setScreenShare(true);
    room.localParticipant.micCalls.length = 0;
    room.localParticipant.camCalls.length = 0;
    room.localParticipant.screenCalls.length = 0;

    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    room.isRecording = true;
    room.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);

    await new Promise((r) => setTimeout(r, 15));
    expect(room.localParticipant.micCalls).toEqual([false]);
    expect(room.localParticipant.camCalls).toEqual([false]);
    expect(room.localParticipant.screenCalls).toEqual([false]);
    expect(session.getSnapshot().reconnectEpoch).toBe(1);
    await session.leave();
  });

  it('unpublishes ScreenShareAudio on setScreenShare(false), pre-consent connect suppression, and reconnect into unconsented recording', async () => {
    const shareAudioTrack = { id: 'screen-audio-1' };
    const shareVideoTrack = { id: 'screen-video-1' };

    // 1. setScreenShare(false) unpublishes lingering ScreenShareAudio even if setScreenShareEnabled(false) leaves it.
    FakeRoom.nextIsRecording = false;
    const session = await createLiveKitAdapter().connect({ ...baseOptions, suppressAutoPublishIfRecording: true });
    const room = FakeRoom.lastInstance!;
    await session.setScreenShare(true);
    room.localParticipant.publications.set(Track.Source.ScreenShare, { source: Track.Source.ScreenShare, track: shareVideoTrack });
    room.localParticipant.publications.set(Track.Source.ScreenShareAudio, { source: Track.Source.ScreenShareAudio, track: shareAudioTrack });
    await session.setScreenShare(false);
    expect(room.localParticipant.unpublishedTracks).toEqual([
      { track: shareVideoTrack, stopOnUnpublish: true },
      { track: shareAudioTrack, stopOnUnpublish: true },
    ]);
    expect(session.getSnapshot().participants[0]?.screenShareAudioOn).toBe(false);

    // 2. Reconnect into unconsented recording stops both ScreenShare and lingering ScreenShareAudio before bumping reconnectEpoch.
    await session.setScreenShare(true);
    room.localParticipant.publications.set(Track.Source.ScreenShareAudio, { source: Track.Source.ScreenShareAudio, track: shareAudioTrack });
    room.localParticipant.unpublishedTracks.length = 0;
    room.localParticipant.screenCalls.length = 0;
    room.isRecording = true;
    room.emit(RoomEvent.Reconnected);
    await new Promise((r) => setTimeout(r, 15));
    expect(room.localParticipant.screenCalls).toEqual([false]);
    expect(room.localParticipant.unpublishedTracks).toEqual([{ track: shareAudioTrack, stopOnUnpublish: true }]);
    expect(session.getSnapshot().participants[0]?.screenShareAudioOn).toBe(false);
    expect(session.getSnapshot().reconnectEpoch).toBe(1);
    await session.leave();

    // 3. Pre-consent connect suppression: ScreenShareAudio is not published before Stay, and any pre-existing publication is unpublished.
    FakeRoom.nextIsRecording = true;
    const origConnect = FakeRoom.prototype.connect;
    FakeRoom.prototype.connect = async function () {
      await origConnect.call(this);
      this.localParticipant.publications.set(Track.Source.ScreenShareAudio, { source: Track.Source.ScreenShareAudio, track: shareAudioTrack });
    };
    try {
      const preConsentSession = await createLiveKitAdapter().connect({
        ...baseOptions,
        suppressAutoPublishIfRecording: true,
        isRecordingConsented: (() => false) as () => boolean,
      });
      const preRoom = FakeRoom.lastInstance!;
      expect(preRoom.localParticipant.micCalls).toEqual([]);
      expect(preRoom.localParticipant.camCalls).toEqual([]);
      expect(preRoom.localParticipant.screenCalls).toEqual([false]);
      expect(preRoom.localParticipant.unpublishedTracks).toEqual([{ track: shareAudioTrack, stopOnUnpublish: true }]);
      expect(preConsentSession.getSnapshot().participants[0]?.screenShareAudioOn).toBe(false);
      await preConsentSession.leave();
    } finally {
      FakeRoom.prototype.connect = origConnect;
    }
  });

  it('disableLocalScreenShare with bestEffort=false still unpublishes ScreenShareAudio when setScreenShareEnabled(false) or ScreenShare unpublish rejects', async () => {
    const shareVideoTrack = { id: 'sv-err-1' };
    const shareAudioTrack = { id: 'sa-err-1' };
    const local = new FakeLocalParticipant('alex-morgan');
    local.publications.set(Track.Source.ScreenShare, { source: Track.Source.ScreenShare, track: shareVideoTrack });
    local.publications.set(Track.Source.ScreenShareAudio, { source: Track.Source.ScreenShareAudio, track: shareAudioTrack });
    local.setScreenShareEnabled = async () => {
      throw new Error('disable screen failed');
    };
    const origUnpublish = local.unpublishTrack.bind(local);
    local.unpublishTrack = async (track: unknown, stopOnUnpublish?: boolean) => {
      if (track === shareVideoTrack) throw new Error('unpublish video failed');
      return origUnpublish(track, stopOnUnpublish);
    };

    await expect(
      disableLocalScreenShare({ ConnectionState, DisconnectReason, Track, ParticipantKind } as never, local, false)
    ).rejects.toThrow('disable screen failed');
    expect(local.unpublishedTracks).toEqual([{ track: shareAudioTrack, stopOnUnpublish: true }]);
    expect(local.getTrackPublication(Track.Source.ScreenShareAudio)).toBeUndefined();
  });

  it('unpublishes pending setScreenShare(true) with ScreenShareAudio and pending setMicrophone(true) resolving after reconnectEpoch increments until Stay', async () => {
    let consented = true;
    FakeRoom.nextIsRecording = false;
    const session = await createLiveKitAdapter().connect({
      ...baseOptions,
      micOn: false,
      cameraOn: false,
      suppressAutoPublishIfRecording: true,
      isRecordingConsented: () => consented,
    });
    const room = FakeRoom.lastInstance!;
    const shareVideoTrack = { id: 'pending-sv' };
    const shareAudioTrack = { id: 'pending-sa' };

    let resolveShare!: () => void;
    let resolveMic!: () => void;
    const origShare = room.localParticipant.setScreenShareEnabled.bind(room.localParticipant);
    const origMic = room.localParticipant.setMicrophoneEnabled.bind(room.localParticipant);
    let holdNext = true;
    room.localParticipant.setScreenShareEnabled = async (enabled: boolean) => {
      if (enabled && holdNext) {
        await new Promise<void>((r) => { resolveShare = r; });
        room.localParticipant.publications.set(Track.Source.ScreenShare, { source: Track.Source.ScreenShare, track: shareVideoTrack });
        room.localParticipant.publications.set(Track.Source.ScreenShareAudio, { source: Track.Source.ScreenShareAudio, track: shareAudioTrack });
      }
      return origShare(enabled);
    };
    room.localParticipant.setMicrophoneEnabled = async (enabled: boolean) => {
      if (enabled && holdNext) {
        await new Promise<void>((r) => { resolveMic = r; });
      }
      return origMic(enabled);
    };

    const pendingShare = session.setScreenShare(true);
    const pendingMic = session.setMicrophone(true);

    // While browser pickers/prompts are pending, LiveKit reconnects into an unconsented recording.
    consented = false;
    room.isRecording = true;
    room.emit(RoomEvent.Reconnected);
    await new Promise((r) => setTimeout(r, 15));
    expect(session.getSnapshot().reconnectEpoch).toBe(1);

    // Pending captures resolve after reconnectEpoch incremented -> must be immediately unpublished.
    holdNext = false;
    room.localParticipant.unpublishedTracks.length = 0;
    resolveShare();
    resolveMic();
    await Promise.all([pendingShare, pendingMic]);

    expect(room.localParticipant.isMicrophoneEnabled).toBe(false);
    expect(room.localParticipant.isScreenShareEnabled).toBe(false);
    expect(room.localParticipant.unpublishedTracks).toEqual([
      { track: shareVideoTrack, stopOnUnpublish: true },
      { track: shareAudioTrack, stopOnUnpublish: true },
    ]);
    expect(session.getSnapshot().participants[0]).toMatchObject({
      micOn: false,
      cameraOn: false,
      screenSharing: false,
      screenShareAudioOn: false,
    });
    expect(session.getSnapshot().mutedByHost).toBe(false);

    // Calling setMicrophone(true) / setScreenShare(true) while still unconsented stays off until Stay.
    await session.setMicrophone(true);
    await session.setScreenShare(true);
    expect(session.getSnapshot().participants[0]).toMatchObject({
      micOn: false,
      screenSharing: false,
      screenShareAudioOn: false,
    });

    // After Stay (consented = true), mic and screen share publish normally.
    consented = true;
    await session.setMicrophone(true);
    await session.setScreenShare(true);
    expect(session.getSnapshot().participants[0]).toMatchObject({
      micOn: true,
      screenSharing: true,
    });
    await session.leave();
  });

  it('suppresses setCamera(true) pre-capture and post-capture into unconsented recording until Stay', async () => {
    let consented = false;
    FakeRoom.nextIsRecording = true;
    const session = await createLiveKitAdapter().connect({
      ...baseOptions,
      micOn: false,
      cameraOn: false,
      suppressAutoPublishIfRecording: true,
      isRecordingConsented: () => consented,
    });
    const room = FakeRoom.lastInstance!;

    // 1. Pre-capture suppression: setCamera(true) while already unconsented never calls setCameraEnabled(true).
    await session.setCamera(true);
    expect(room.localParticipant.camCalls).toEqual([]);
    expect(session.getSnapshot().participants[0]?.cameraOn).toBe(false);

    // 2. Post-capture suppression: setCamera(true) starts while consented, recording flips unconsented while capture awaits.
    consented = true;
    room.isRecording = false;
    room.emit(RoomEvent.RecordingStatusChanged, false);
    let releaseCam!: () => void;
    let holdCam = true;
    const origCam = room.localParticipant.setCameraEnabled.bind(room.localParticipant);
    room.localParticipant.setCameraEnabled = async (enabled: boolean) => {
      if (enabled && holdCam) {
        await new Promise<void>((r) => { releaseCam = r; });
      }
      return origCam(enabled);
    };

    const pendingCam = session.setCamera(true);
    consented = false;
    room.isRecording = true;
    room.emit(RoomEvent.Reconnected);
    await new Promise((r) => setTimeout(r, 15));
    expect(session.getSnapshot().reconnectEpoch).toBe(1);

    holdCam = false;
    room.localParticipant.camCalls.length = 0;
    releaseCam();
    await pendingCam;

    expect(room.localParticipant.camCalls).toEqual([true, false]);
    expect(room.localParticipant.isCameraEnabled).toBe(false);
    expect(session.getSnapshot().participants[0]?.cameraOn).toBe(false);

    // 3. After Stay (consented = true), setCamera(true) publishes normally.
    consented = true;
    await session.setCamera(true);
    expect(session.getSnapshot().participants[0]?.cameraOn).toBe(true);
    await session.leave();
  });
});
