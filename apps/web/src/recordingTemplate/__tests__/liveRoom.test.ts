import { describe, expect, it } from 'bun:test';
import { loadLiveKitClient } from '../../api/media/livekitSession';
import { createLiveRoom, type LiveRoomHandle, type RoomClass } from '../liveRoom';
import { EGRESS_PARTICIPANT_KIND, ROOM_EVENT, type ParticipantLike, type RoomListener } from '../roomLike';

const URL = 'wss://livekit.example.test/rtc';
const TOKEN = 'token-for-test-only-1234';

class FakeLiveRoom implements LiveRoomHandle {
  readonly remoteParticipants = new Map<string, ParticipantLike>();
  readonly connects: Array<{ url: string; token: string; options: { autoSubscribe: boolean } }> = [];
  readonly listeners = new Map<string, Set<RoomListener>>();

  connect(url: string, token: string, options: { autoSubscribe: boolean }): Promise<unknown> {
    this.connects.push({ url, token, options });
    return Promise.resolve();
  }
  on(event: string, listener: RoomListener): void {
    const set = this.listeners.get(event) ?? new Set<RoomListener>();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: RoomListener): void {
    this.listeners.get(event)?.delete(listener);
  }
}

/** A Room class that records each instance it builds. */
function roomClass(built: FakeLiveRoom[]): RoomClass {
  return class extends FakeLiveRoom {
    constructor() {
      super();
      built.push(this);
    }
  };
}

const listener = (): RoomListener => () => {};

describe('live room adapter', () => {
  it('reports no participants, and builds no room, until connect', () => {
    const built: FakeLiveRoom[] = [];
    const room = createLiveRoom(async () => roomClass(built));
    expect(room.remoteParticipants.size).toBe(0);
    expect(built).toHaveLength(0);
  });

  it('builds one room on connect, with autoSubscribe, and attaches the listeners registered before it', async () => {
    const built: FakeLiveRoom[] = [];
    const room = createLiveRoom(async () => roomClass(built));
    const onTrack = listener();
    room.on(ROOM_EVENT.TrackSubscribed, onTrack);
    await Promise.all([room.connect(URL, TOKEN, { autoSubscribe: true }), room.connect(URL, TOKEN, { autoSubscribe: true })]);
    expect(built).toHaveLength(1);
    expect(built[0]?.connects).toEqual([
      { url: URL, token: TOKEN, options: { autoSubscribe: true } },
      { url: URL, token: TOKEN, options: { autoSubscribe: true } },
    ]);
    expect([...(built[0]?.listeners.get(ROOM_EVENT.TrackSubscribed) ?? [])]).toEqual([onTrack]);
  });

  it('forwards listeners to the room once it exists, and removes them from either side', async () => {
    const built: FakeLiveRoom[] = [];
    const room = createLiveRoom(async () => roomClass(built));
    const early = listener();
    const late = listener();
    room.on(ROOM_EVENT.Disconnected, early);
    await room.connect(URL, TOKEN, { autoSubscribe: true });
    room.on(ROOM_EVENT.Disconnected, late);
    expect(built[0]?.listeners.get(ROOM_EVENT.Disconnected)?.size).toBe(2);
    room.off(ROOM_EVENT.Disconnected, early);
    expect([...(built[0]?.listeners.get(ROOM_EVENT.Disconnected) ?? [])]).toEqual([late]);
  });

  it('does not attach a listener removed before connect', async () => {
    const built: FakeLiveRoom[] = [];
    const room = createLiveRoom(async () => roomClass(built));
    const gone = listener();
    room.on(ROOM_EVENT.ParticipantConnected, gone);
    room.off(ROOM_EVENT.ParticipantConnected, gone);
    await room.connect(URL, TOKEN, { autoSubscribe: true });
    expect(built[0]?.listeners.get(ROOM_EVENT.ParticipantConnected)?.size ?? 0).toBe(0);
  });

  it('rejects connect when the module fails to load, and builds no room', async () => {
    const built: FakeLiveRoom[] = [];
    const room = createLiveRoom(async () => {
      throw new TypeError('chunk failed');
    });
    await expect(room.connect(URL, TOKEN, { autoSubscribe: true })).rejects.toThrow('chunk failed');
    expect(built).toHaveLength(0);
  });

  it('uses the same event names and participant kind as the installed livekit-client', async () => {
    const client = await loadLiveKitClient();
    for (const [name, value] of Object.entries(ROOM_EVENT)) {
      expect(client.RoomEvent[name as keyof typeof client.RoomEvent]).toBe(value);
    }
    expect(client.ParticipantKind.EGRESS).toBe(EGRESS_PARTICIPANT_KIND);
  }, 20000);
});
