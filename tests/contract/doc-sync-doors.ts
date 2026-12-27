// The document socket has three doors: the real server, the demo, and the fake room the client's own
// tests run against. The rows (doc-sync-rows-*.contract.test.ts) put one set of assertions to all
// three, so the fake is proved and not only read. The server and the demo are one code path through
// the API; the fake is `FakeRoom` behind a WebSocket-like class, so `DocSocket` drives all three.
import { afterEach, describe, expect } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { FakeRoom, nameOf, type RoomConnection } from "../../apps/web/src/lib/docSync/__tests__/support/fakeRoom.ts";
import {
  appendParagraph,
  CRDT,
  createAsset,
  decodeAck,
  decodeSync,
  deleteGrant,
  DocSocket,
  docTicket,
  editOf,
  fetchState,
  FIXTURE_DISPLAY_NAME,
  fromUtf8,
  type GrantRole,
  grantWithId,
  ownedDoc,
  setGrantRole,
  type SyncFrame,
  TAG,
} from "./crdt-fixtures.ts";
import { nameLive, restore } from "./crdt-versions-fixtures.ts";
import { createThread, deleteComment, setResolved, type Thread } from "./doc-comments-fixtures.ts";
import { WEB_ORIGIN } from "./fixtures.ts";
import { type ContractTarget, describeContract, type OpenSocket } from "./harness.ts";
import { json, type Person, person } from "./org-fixtures.ts";
import { logout, openWith, type Socket, ticketFor } from "./ws-fixtures.ts";

export const COMMENTS = 0x07;
export const ROLE = 0x08;
/** The server's `max_document_sockets_per_user`. */
export const PLACES = 32;

export type DoorKind = "server" | "demo" | "fake";

export interface SyncDoc {
  id: string;
  owner: Who;
}

export interface Who {
  userId: string;
  /** The display name the session holds. */
  name: string;
}

export interface SyncDoor {
  kind: DoorKind;
  /** A new empty document and its owner. */
  doc(): Promise<SyncDoc>;
  /** One more empty document of the same owner. */
  another(doc: SyncDoc): Promise<SyncDoc>;
  /** A new person with `role` on the document. */
  member(doc: SyncDoc, role: GrantRole): Promise<Who>;
  ticket(who: Who, doc: SyncDoc): Promise<string>;
  /** A socket of the document, opened, with nothing sent yet. */
  open(doc: SyncDoc): Promise<DocSocket>;
  /** The stored state, read as the owner. */
  state(doc: SyncDoc): Promise<{ generation: number; update: Uint8Array }>;
  /** Changes what a member may do; null takes the access away. */
  setRole(who: Who, doc: SyncDoc, role: GrantRole | null): Promise<void>;
  /** Remembers the document as it is now; the answer restores it. */
  checkpoint(doc: SyncDoc): Promise<() => Promise<void>>;
  /** Makes a comment thread; `resolve` and `remove` change it again. */
  thread(doc: SyncDoc): Promise<{ id: string; resolve(): Promise<void>; remove(): Promise<void> }>;
  endSession(who: Who): Promise<void>;
  /** Takes all of the person's places; the answer frees one. The fake sets its switch. */
  fillPlaces(who: Who, doc: SyncDoc): Promise<() => Promise<void>>;
  /** Three refused frames of this person on this document. The fake sets its switch. */
  strikeOut(who: Who, doc: SyncDoc): Promise<void>;
  /** Holds the next SYNC back until the answer is called. The server and the demo cannot. */
  holdSync(doc: SyncDoc): () => Promise<void>;
}

/**
 * What the fake room leaves out, with the reason. A row that names one of these keys runs on the
 * server and the demo only. For `placeCount` and `strikeCount` the fake also has a switch
 * (`limit`), so the plain rows of both still compare code, ERROR and moment there.
 */
export const FAKE_LEAVES_OUT = {
  schema: "the fake holds no doc-schema.v1.json: root, element and attribute rules belong to the codec",
  blobs: "the fake has no organization and no blob store",
  otherDocumentTickets: "one FakeRoom is one document, so a ticket of another document cannot exist",
  placeCount: "the fake does not count sockets per person; its switch refuses everyone",
  strikeCount: "the fake does not count strikes per person and document; its switch refuses everyone",
  gatewaySockets: "the fake has no /v1/ws",
  clientIds:
    "the fake binds no client id to its first writer; the server does (doc-sync-rows-live, 'a client id belongs to " +
    "the person who first wrote with it')",
  presenceThrottle: "the fake passes every presence on at once; the server sends at most one change per 100 ms",
  revalidation:
    "the fake never looks at a role again by itself, and takes the role at the moment of joining; the server takes it " +
    "at sign-in and looks again after a change of access and once a minute",
  timeouts: "the fake waits for the sign-in and for HELLO without an end; the server closes 4408",
  operationalLimits: "the fake has no rate budget, idle time, room or memory cap, or document size limit",
} as const;

export type LeftOut = keyof typeof FAKE_LEAVES_OUT;

export interface Doors {
  /** The door of this run; call it inside a test. */
  door(): SyncDoor;
  /** The API behind the door; only rows that the fake leaves out may ask. */
  target(): ContractTarget;
  /** Registers on every door, or on the server and the demo only when the fake leaves it out. */
  unless(leftOut: LeftOut, register: () => void): void;
}

/** The feature that serves the document socket. It is migrated, so its suites run on the demo too. */
export const DOC_SYNC = "docs.versions";

/** Registers `suite` for the server, the demo and the fake room. */
export function forEveryDoor(suite: (doors: Doors) => void): void {
  describeContract(DOC_SYNC, (target) => {
    const opened: DocSocket[] = [];
    afterEach(async () => {
      const sockets = opened.splice(0);
      for (const socket of sockets) socket.close();
      await Promise.all(sockets.map((socket) => socket.closedWithin()));
    });
    suite({ door: () => apiDoor(target(), opened), target, unless: (_, register) => register() });
  });
  describe(`${DOC_SYNC} (fake room)`, () => {
    const rooms = new Map<string, FakeRoom>();
    suite({
      door: () => fakeDoor(rooms),
      target: () => {
        throw new Error("the fake room has no API");
      },
      unless: () => {},
    });
  });
}

// ---- The server and the demo

interface ApiWho extends Who {
  person: Person;
  grants: Map<string, string>;
}

const apiWho = (person: Person): ApiWho => ({ userId: person.userId, name: FIXTURE_DISPLAY_NAME, person, grants: new Map() });
const personOf = (who: Who): Person => (who as ApiWho).person;

async function openSocket(path: string, open: OpenSocket): Promise<DocSocket> {
  const socket = new DocSocket(path, WEB_ORIGIN, open);
  await socket.opened;
  return socket;
}

/** `opened` collects every socket of this door, for the caller to close. */
export function apiDoor(target: ContractTarget, opened: DocSocket[]): SyncDoor {
  const door: SyncDoor = {
    kind: target.name,
    async doc() {
      const { owner, asset } = await ownedDoc(target);
      return { id: asset.id, owner: apiWho(owner) };
    },
    async another(doc) {
      const asset = await createAsset(target, personOf(doc.owner), "doc", "Hiring plan");
      return { id: asset.id, owner: doc.owner };
    },
    async member(doc, role) {
      const owner = personOf(doc.owner);
      const who = apiWho(await person(target, "member", owner.orgId));
      who.grants.set(doc.id, await grantWithId(target, owner, doc.id, who.person, role));
      return who;
    },
    ticket: (who, doc) => docTicket(target, personOf(who), doc.id),
    async open(doc) {
      const socket = await openSocket(`${CRDT}/${doc.id}/ws`, target.openSocket);
      opened.push(socket);
      return socket;
    },
    state: (doc) => fetchState(target, personOf(doc.owner), doc.id),
    async setRole(who, doc, role) {
      const grantId = (who as ApiWho).grants.get(doc.id);
      if (grantId === undefined) throw new Error("this person holds no grant of their own here");
      if (role === null) await deleteGrant(target, personOf(doc.owner), doc.id, grantId);
      else await setGrantRole(target, personOf(doc.owner), doc.id, grantId, role);
    },
    async checkpoint(doc) {
      const owner = personOf(doc.owner);
      const version = await nameLive(target, owner, doc.id, "Before the review");
      return async () => {
        const { generation } = await fetchState(target, owner, doc.id);
        await json(await restore(target, owner, doc.id, version.id, { expectedGeneration: generation }), 200);
      };
    },
    async thread(doc) {
      const owner = personOf(doc.owner);
      const { generation } = await fetchState(target, owner, doc.id);
      const thread: Thread = await createThread(target, owner, doc.id, { generation });
      return {
        id: thread.id,
        resolve: async () => {
          await json(await setResolved(target, owner, doc.id, thread.id, true), 200);
        },
        remove: async () => {
          expect((await deleteComment(target, owner, doc.id, thread.rootComment.id)).status).toBe(204);
        },
      };
    },
    endSession: (who) => logout(target, personOf(who)),
    async fillPlaces(who, doc) {
      const open: Joined[] = [];
      for (let place = 0; place < PLACES; place += 1) {
        const joined = await enter(door, who, doc);
        open.push(joined);
      }
      return async () => {
        const first = open.shift();
        if (!first) throw new Error("no place left to free");
        first.socket.close();
        await first.socket.closedWithin();
      };
    },
    async strikeOut(who, doc) {
      // A refused HELLO, a refused frame after SYNC and a refused content: every 4400 is a strike.
      const early = await door.open(doc);
      early.auth(await door.ticket(who, doc));
      early.send(Uint8Array.of(TAG.HELLO, 0x80));
      await refused(early, 4400, "invalid_request");
      const text = await enter(door, who, doc);
      text.socket.send(JSON.stringify({ type: "ping" }));
      await refused(text.socket, 4400, "invalid_request");
      const content = await enter(door, who, doc);
      content.socket.update(content.generation, Uint8Array.of(9, 9, 9));
      await refused(content.socket, 4400, "invalid_request");
    },
    holdSync: () => async () => {},
  };
  return door;
}

/** `count` sockets of `/v1/ws` for `who`, left open. Server and demo only. */
export async function gatewaySockets(target: ContractTarget, who: Who, count: number): Promise<Socket[]> {
  const sockets: Socket[] = [];
  for (let i = 0; i < count; i += 1) {
    const socket = await openWith(await ticketFor(target, personOf(who)), WEB_ORIGIN, target.openSocket);
    await socket.next((frame) => frame.type === "ready");
    sockets.push(socket);
  }
  return sockets;
}

/** The signed-in person behind `who`, for calls only the API has. */
export const apiPerson = personOf;

// ---- The fake room

/** The part of a WebSocket that `DocSocket` uses, over one connection of a `FakeRoom`. */
class FakeRoomSocket {
  binaryType = "arraybuffer";
  readyState: number = WebSocket.CONNECTING;
  private listeners = new Map<string, ((event: unknown) => void)[]>();
  private readonly conn: RoomConnection;
  private done = false;

  constructor(room: FakeRoom) {
    this.conn = room.connect({
      message: (bytes) => {
        const data = bytes.slice().buffer;
        // One queue for both directions, so frames and the close keep their order, as on a wire.
        queueMicrotask(() => {
          if (!this.done) this.emit("message", { data });
        });
      },
      close: (code) => queueMicrotask(() => this.finish(code)),
    });
    queueMicrotask(() => {
      this.readyState = WebSocket.OPEN;
      this.emit("open", {});
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string | Uint8Array): void {
    const copy = typeof data === "string" ? data : data.slice();
    queueMicrotask(() => this.conn.receive(copy));
  }

  close(): void {
    queueMicrotask(() => {
      if (this.done) return;
      this.conn.clientClosed();
      this.finish(1000);
    });
  }

  private finish(code: number): void {
    if (this.done) return;
    this.done = true;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", { code, reason: "" });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const NAMES = ["grace", "alan", "katherine", "linus", "barbara", "edsger"];

export function fakeDoor(rooms: Map<string, FakeRoom> = new Map()): SyncDoor {
  let people = 0;
  const roomOf = (doc: SyncDoc): FakeRoom => {
    const room = rooms.get(doc.id);
    if (!room) throw new Error("no such document");
    return room;
  };
  const newDoc = (owner: Who): SyncDoc => {
    const id = `doc-${rooms.size + 1}`;
    rooms.set(id, new FakeRoom({ lines: [] }));
    return { id, owner };
  };
  const door: SyncDoor = {
    kind: "fake",
    doc: async () => newDoc({ userId: "ada", name: nameOf("ada") }),
    another: async (doc) => newDoc(doc.owner),
    async member(doc, role) {
      people += 1;
      const userId = `${NAMES[people % NAMES.length]}-${people}`;
      roomOf(doc).setRole(userId, role, { close: false });
      return { userId, name: nameOf(userId) };
    },
    ticket: async (who, doc) => roomOf(doc).issueTicket(who.userId),
    async open(doc) {
      const room = roomOf(doc);
      return openSocket(`${CRDT}/${doc.id}/ws`, () => new FakeRoomSocket(room) as unknown as WebSocket);
    },
    async state(doc) {
      const room = roomOf(doc);
      return { generation: room.generation, update: room.snapshot() };
    },
    setRole: async (who, doc, role) => roomOf(doc).setRole(who.userId, role),
    async checkpoint(doc) {
      const room = roomOf(doc);
      const kept = room.snapshot();
      return async () => room.restore(kept);
    },
    async thread(doc) {
      const room = roomOf(doc);
      const id = "thread-1";
      room.comment(id, "created");
      return {
        id,
        resolve: async () => room.comment(id, "updated"),
        remove: async () => room.comment(id, "deleted"),
      };
    },
    async endSession(who) {
      for (const room of rooms.values()) room.endSession(who.userId);
    },
    async fillPlaces(_, doc) {
      const room = roomOf(doc);
      room.limit = "onAuth";
      return async () => {
        room.limit = null;
      };
    },
    async strikeOut(_, doc) {
      roomOf(doc).limit = "onHello";
    },
    holdSync(doc) {
      const room = roomOf(doc);
      room.holdSync();
      // After every microtask: the frames sent so far have reached the room.
      return async () => {
        await new Promise((resolve) => setImmediate(resolve));
        room.releaseSync();
      };
    },
  };
  return door;
}

// ---- What the rows do

export interface Joined {
  socket: DocSocket;
  sync: SyncFrame;
  doc: Y.Doc;
  generation: number;
}

/** Ticket, auth, HELLO with the state vector of `ydoc`, and the SYNC diff applied to it. */
export async function enter(door: SyncDoor, who: Who, doc: SyncDoc, ydoc = new Y.Doc()): Promise<Joined> {
  const ticket = await door.ticket(who, doc);
  const { generation } = await door.state(doc);
  const socket = await door.open(doc);
  socket.auth(ticket);
  socket.hello(generation, Y.encodeStateVector(ydoc));
  const sync = decodeSync((await socket.next(TAG.SYNC)).body);
  Y.applyUpdate(ydoc, sync.diff);
  return { socket, sync, doc: ydoc, generation: sync.generation };
}

/** Appends one paragraph, sends it and waits for its ACK. */
export async function write(joined: Joined, words: string): Promise<{ update: Uint8Array; seq: number }> {
  const update = editOf(joined.doc, () => appendParagraph(joined.doc, words));
  joined.socket.update(joined.generation, update);
  return { update, seq: decodeAck((await joined.socket.next(TAG.ACK)).body).seq };
}

/** An ERROR frame with `error`, then the close with `code`. */
export async function refused(socket: DocSocket, code: number, error: string, timeoutMs = 3000): Promise<void> {
  await socket.expectClose(code, timeoutMs);
  expect(JSON.parse(fromUtf8(socket.history[socket.closedAfter - 1].body))).toEqual({ code: error });
}

/** A close with no ERROR frame before it. */
export async function plainClose(socket: DocSocket, code: number): Promise<void> {
  expect((await socket.closedWithin()).code).toBe(code);
  expect(socket.history.filter((frame) => frame.tag === TAG.ERROR)).toEqual([]);
}

export const tags = (socket: DocSocket): number[] => socket.history.map((frame) => frame.tag);

/** Opens a socket and sends the auth frame with a fresh ticket of `who`. */
export async function authed(door: SyncDoor, who: Who, doc: SyncDoc): Promise<DocSocket> {
  const ticket = await door.ticket(who, doc);
  const socket = await door.open(doc);
  socket.auth(ticket);
  return socket;
}

/** Waits until a sign-in sent just before has been handled: it has no answer of its own. */
export async function signedIn(door: SyncDoor, doc: SyncDoc): Promise<void> {
  if (door.kind === "fake") await new Promise((resolve) => setImmediate(resolve));
  else (await enter(door, doc.owner, doc)).socket.close();
}

/** An update holding no changes and no deletions. */
export const EMPTY_UPDATE = Uint8Array.of(0, 0);
