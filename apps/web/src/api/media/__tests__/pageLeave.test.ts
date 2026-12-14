import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const page = new EventTarget();
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });

/** Follows livekit-client 2.x: both page events are hooked unless the option is false. */
class FakeRoom {
  static last: FakeRoom;
  disconnects = 0;
  state = 'disconnected';
  isRecording = false;
  activeSpeakers = [];
  remoteParticipants = new Map();
  localParticipant = {
    identity: 'alex-morgan',
    getTrackPublication: () => undefined,
    publishData: async () => {},
    setMicrophoneEnabled: async () => undefined,
    setCameraEnabled: async () => undefined,
  };
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(private options: { disconnectOnPageLeave?: boolean }) {
    FakeRoom.last = this;
  }
  on(event: string, fn: (...args: unknown[]) => void): this {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  async connect(): Promise<void> {
    this.state = 'connected';
    if (this.options.disconnectOnPageLeave ?? true) {
      page.addEventListener('pagehide', () => void this.disconnect());
      page.addEventListener('beforeunload', () => void this.disconnect());
    }
  }
  async disconnect(): Promise<void> {
    this.disconnects += 1;
    this.state = 'disconnected';
    for (const fn of this.handlers.get('disconnected') ?? []) fn(1);
  }
}

mock.module('livekit-client', () => ({
  Room: FakeRoom,
  RoomEvent: new Proxy({}, { get: (_t, name: string) => name[0].toLowerCase() + name.slice(1) }),
  Track: {
    Source: {
      Camera: 'camera',
      Microphone: 'microphone',
      ScreenShare: 'screen_share',
      ScreenShareAudio: 'screen_share_audio',
    },
  },
  AudioPresets: { musicStereo: { maxBitrate: 64_000 } },
  DisconnectReason: { CLIENT_INITIATED: 1 },
  ConnectionState: { Disconnected: 'disconnected', Connected: 'connected' },
  ParticipantKind: { EGRESS: 2 },
}));

const { createLiveKitAdapter } = await import('../livekitSession');

const connect = () =>
  createLiveKitAdapter().connect({
    serverUrl: 'wss://livekit.achilles.local',
    token: 'jwt-token-1',
    identity: 'alex-morgan',
    userId: 'user-alex',
    meetingId: 'meeting-1',
    micOn: false,
    cameraOn: false,
  });

describe('leaving the page during a meeting', () => {
  beforeEach(() => page.dispatchEvent(new Event('pagehide')));
  afterAll(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it('stays in the meeting on beforeunload, which a file download also fires', async () => {
    const session = await connect();
    page.dispatchEvent(new Event('beforeunload'));
    expect(FakeRoom.last.disconnects).toBe(0);
    expect(session.getSnapshot().connection).toBe('connected');
    await session.leave();
  });

  it('disconnects once on pagehide, when the page really goes away', async () => {
    const session = await connect();
    page.dispatchEvent(new Event('pagehide'));
    expect(FakeRoom.last.disconnects).toBe(1);
    expect(session.getSnapshot().connection).toBe('disconnected');
    page.dispatchEvent(new Event('pagehide'));
    expect(FakeRoom.last.disconnects).toBe(1);
  });

  it('drops its page listener after leave', async () => {
    const session = await connect();
    await session.leave();
    const before = FakeRoom.last.disconnects;
    page.dispatchEvent(new Event('pagehide'));
    expect(FakeRoom.last.disconnects).toBe(before);
  });
});
