import { loadLiveKitClient } from '../api/media/livekitSession';
import type { ParticipantLike, RoomListener, RoomLike } from './roomLike';

/**
 * The part of livekit-client's Room that the page calls. The module types its events by enum, so the
 * page passes the same string values (ROOM_EVENT, checked against the module in liveRoom.test.ts).
 */
export interface LiveRoomHandle {
  readonly remoteParticipants: ReadonlyMap<string, ParticipantLike>;
  connect(url: string, token: string, options: { autoSubscribe: boolean }): Promise<unknown>;
  on(event: string, listener: RoomListener): unknown;
  off(event: string, listener: RoomListener): unknown;
}

export type RoomClass = new () => LiveRoomHandle;

const NO_PARTICIPANTS: ReadonlyMap<string, ParticipantLike> = new Map();

/**
 * A RoomLike over a livekit-client Room. The module loads and the Room is built on the first connect,
 * so the page can register its listeners first: they are attached to the Room when it is built.
 * Concurrent connects share one Room. A second Room with the same identity would make LiveKit
 * disconnect the first.
 */
export function createLiveRoom(loadRoomClass: () => Promise<RoomClass> = loadLiveKitRoomClass): RoomLike {
  const pending = new Map<string, Set<RoomListener>>();
  let room: LiveRoomHandle | null = null;
  let opened: Promise<LiveRoomHandle> | null = null;

  const open = (): Promise<LiveRoomHandle> => {
    opened ??= loadRoomClass().then((Room) => {
      const next = new Room();
      for (const [event, listeners] of pending) {
        for (const listener of listeners) next.on(event, listener);
      }
      room = next;
      return next;
    });
    return opened;
  };

  return {
    get remoteParticipants() {
      return room?.remoteParticipants ?? NO_PARTICIPANTS;
    },
    async connect(url, token, options) {
      const next = await open();
      return next.connect(url, token, options);
    },
    on(event, listener) {
      if (room) {
        room.on(event, listener);
        return;
      }
      const set = pending.get(event) ?? new Set<RoomListener>();
      set.add(listener);
      pending.set(event, set);
    },
    off(event, listener) {
      pending.get(event)?.delete(listener);
      room?.off(event, listener);
    },
  };
}

/**
 * Loads the module and returns its Room class. Logs are limited to warnings: livekit logs "signal
 * connecting to <url>" at info, and that line puts the room URL into the console that Egress copies.
 */
async function loadLiveKitRoomClass(): Promise<RoomClass> {
  const client = await loadLiveKitClient();
  client.setLogLevel('warn');
  return client.Room as unknown as RoomClass;
}
