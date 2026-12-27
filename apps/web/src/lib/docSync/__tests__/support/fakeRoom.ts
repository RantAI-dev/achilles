// A document room over a real Y.Doc that follows docs/realtime.md, "Document socket". It has its own
// frame code (wire.ts) and switches by which a test makes the network or the server fail.
import * as Y from 'yjs';
import { fragmentOf, paragraph } from './docs';
import * as wire from './wire';

export type Role = keyof typeof wire.ROLE_BYTES;

/** How the room treats one UPDATE of a member who may write. */
export type UpdateFault =
  | 'dropBeforeCommit'
  | 'dropAfterCommit'
  | 'dropAfterAck'
  | { refuse: number; error?: string | null };

/** The other end of one socket. */
export interface Link {
  message(bytes: Uint8Array): void;
  close(code: number): void;
}

export interface Received {
  at: number;
  text: boolean;
  bytes: Uint8Array;
}

const ERROR_CODES: Record<number, string> = {
  4400: 'invalid_request',
  4401: 'unauthenticated',
  4403: 'permission_denied',
  4408: 'timeout',
  4409: 'conflict',
  4413: 'update_too_costly',
  4429: 'rate_limited',
};
const TICKET_MS = 30_000;
const MAX_MESSAGE = 1024 * 1024;
const MAX_AUTH = 4096;
const MAX_AWARENESS = 4096;

/** The display name the fake's directory holds for a person: never the id, so the two cannot be mixed up. */
export const nameOf = (userId: string): string => `Name of ${userId}`;

/**
 * The real server is yrs, which keeps the formats it gets. A Y.Doc would tidy redundant formats of a
 * remote change by itself, and then hold something no member holds.
 */
export function serverDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    (transaction as unknown as { _needFormattingCleanup: boolean })._needFormattingCleanup = false;
  });
  return doc;
}

export class RoomConnection {
  /** Every frame the client sent on this socket, also after the room ended it. */
  readonly frames: Received[] = [];
  userId = '';
  stage: 'auth' | 'hello' | 'joined' | 'closed' = 'auth';
  /** Set when the client closed the socket itself. */
  closedByClient = false;
  /** HELLO arrived and its SYNC is held. */
  helloSeen = false;
  openedAt: number;
  /** The role the socket acts with, read when it joined. */
  memberRole: Role | null = null;
  /** Frames that arrived after a HELLO whose SYNC is held. */
  pending: { text: boolean; bytes: Uint8Array }[] = [];
  presence: unknown = null;
  /** It had a presence once, so its leaving is announced. */
  hadPresence = false;

  constructor(
    private readonly room: FakeRoom,
    readonly id: string,
    private readonly link: Link,
  ) {
    this.openedAt = room.now();
  }

  receive(data: string | Uint8Array): void {
    const text = typeof data === 'string';
    const bytes = text ? wire.toUtf8(data) : data.slice();
    this.frames.push({ at: this.room.now(), text, bytes });
    if (this.stage !== 'closed') this.room.handle(this, text, bytes);
  }

  send(bytes: Uint8Array): void {
    if (this.stage !== 'closed') this.link.message(bytes);
  }

  /** The room, or the network, ends the socket. */
  end(code: number): void {
    if (this.stage === 'closed') return;
    this.stage = 'closed';
    this.link.close(code);
    this.room.left(this);
  }

  clientClosed(): void {
    this.closedByClient = true;
    if (this.stage === 'closed') return;
    this.stage = 'closed';
    this.room.left(this);
  }

  /** The binary frames of one tag. */
  framesOf(tag: number): Received[] {
    return this.frames.filter((frame) => !frame.text && frame.bytes[0] === tag);
  }

  /** The update bytes of the UPDATE frames, in order. */
  updates(): Uint8Array[] {
    return this.framesOf(wire.TAG.update).map((frame) => wire.readGenerationFrame(frame.bytes).rest);
  }
}

export class FakeRoom {
  doc = serverDoc();
  generation = 1;
  readonly now: () => number;
  readonly connections: RoomConnection[] = [];
  /** How often the room answered 4400. */
  invalid = 0;

  /** Answers 4429 to every socket, after auth or after HELLO. */
  limit: 'onAuth' | 'onHello' | null = null;
  /** The next HELLOs that get `state_refetch`. */
  refetches = 0;
  /** Drops every socket that sends HELLO, as a lost network would. */
  dropOnHello = false;

  private seq = 0;
  private tickets = new Map<string, { userId: string; at: number }>();
  private roles = new Map<string, Role | null>();
  private faults: { fault: UpdateFault; times: number }[] = [];
  private acksHeld = false;
  private heldAcks: { conn: RoomConnection; frame: Uint8Array }[] = [];
  private syncsHeld = false;
  private heldSyncs: { conn: RoomConnection; stateVector: Uint8Array }[] = [];

  constructor(options: { now?: () => number; lines?: string[] } = {}) {
    this.now = options.now ?? (() => 0);
    const lines = options.lines ?? ['Shared plan', 'Second point'];
    fragmentOf(this.doc).push(lines.map(paragraph));
  }

  // --- access

  role(userId: string): Role | null {
    const role = this.roles.get(userId);
    return role === undefined ? 'editor' : role;
  }

  /**
   * Changes what a person may do; null takes the view away. As the server's recheck does, it judges
   * each member by the role that member holds: an editor lowered below editor, or anyone who lost the
   * view, is closed 4403 unless `close` is false. A member that stays takes the new role at once, higher
   * or lower, and is told with a ROLE frame. A socket before HELLO is judged when it joins.
   */
  setRole(userId: string, role: Role | null, options: { close?: boolean } = {}): void {
    this.roles.set(userId, role);
    const lost: RoomConnection[] = [];
    for (const conn of this.live()) {
      // A held SYNC is a join under way: the server refuses it as soon as the view is gone.
      const member = conn.stage === 'joined' || (conn.helloSeen && role === null);
      if (conn.userId !== userId || !member) continue;
      const dropped = role === null || (conn.memberRole === 'editor' && role !== 'editor');
      if (dropped && options.close !== false) lost.push(conn);
      else if (role !== conn.memberRole) {
        conn.memberRole = role;
        // An editor lowered with `close: false` hears nothing: the server never sends one a ROLE frame.
        if (!dropped && role !== null) conn.send(wire.roleFrame(wire.ROLE_BYTES[role]));
      }
    }
    for (const conn of lost) this.end(conn, 4403);
  }

  // --- HTTP

  issueTicket(userId: string): string {
    const ticket = `ticket-${this.tickets.size + 1}-${userId}`;
    this.tickets.set(ticket, { userId, at: this.now() });
    return ticket;
  }

  /** `GET .../state`; null when the person may not view. */
  stateFor(userId: string): { generation: number; update: Uint8Array } | null {
    if (this.role(userId) === null) return null;
    return { generation: this.generation, update: this.snapshot() };
  }

  snapshot(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  /** The session of a person ends: their tickets die and their sockets close 4401. */
  endSession(userId: string): void {
    for (const [ticket, held] of this.tickets) {
      if (held.userId === userId) this.tickets.delete(ticket);
    }
    for (const conn of this.live()) {
      if (conn.userId === userId) this.end(conn, 4401);
    }
  }

  // --- the socket

  connect(link: Link): RoomConnection {
    const conn = new RoomConnection(this, `conn-${this.connections.length + 1}`, link);
    this.connections.push(conn);
    return conn;
  }

  live(): RoomConnection[] {
    return this.connections.filter((conn) => conn.stage !== 'closed');
  }

  joined(): RoomConnection[] {
    return this.connections.filter((conn) => conn.stage === 'joined');
  }

  /** The newest socket. */
  last(): RoomConnection {
    return this.connections[this.connections.length - 1];
  }

  /** ERROR (before every 44xx code), then the close. `error: null` leaves the ERROR frame out. */
  end(conn: RoomConnection, code: number, error?: string | null): void {
    const name = error === undefined ? ERROR_CODES[code] : error;
    if (name) conn.send(wire.jsonFrame(wire.TAG.error, { code: name }));
    if (code === 4400) this.invalid += 1;
    conn.end(code);
  }

  drop(conn: RoomConnection = this.last()): void {
    conn.end(1006);
  }

  handle(conn: RoomConnection, text: boolean, bytes: Uint8Array): void {
    if (conn.stage === 'auth') return this.auth(conn, text, bytes);
    // The server reads on after HELLO: what comes before the SYNC is handled after it, in order.
    if (conn.stage === 'hello' && conn.helloSeen) {
      conn.pending.push({ text, bytes });
      return;
    }
    if (text) return this.end(conn, 4400);
    // Too big a message is closed with no ERROR frame.
    if (bytes.length > MAX_MESSAGE) return conn.end(1009);
    if (conn.stage === 'hello') {
      if (bytes[0] !== wire.TAG.hello) return this.end(conn, 4400);
      return this.hello(conn, bytes);
    }
    if (bytes[0] === wire.TAG.update) return this.update(conn, bytes);
    if (bytes[0] === wire.TAG.awareness) return this.relayAwareness(conn, bytes);
    return this.end(conn, 4400);
  }

  private auth(conn: RoomConnection, text: boolean, bytes: Uint8Array): void {
    if (!text) return this.end(conn, 4401);
    // Too long a sign-in is closed with no ERROR frame.
    if (bytes.length > MAX_AUTH) return conn.end(1009);
    let frame: { type?: string; ticket?: string };
    try {
      frame = (JSON.parse(wire.fromUtf8(bytes)) ?? {}) as typeof frame;
    } catch {
      return this.end(conn, 4401);
    }
    if (frame.type !== 'auth') return this.end(conn, 4401);
    const ticket = this.tickets.get(frame.ticket ?? '');
    this.tickets.delete(frame.ticket ?? '');
    if (!ticket || this.now() - ticket.at > TICKET_MS) return this.end(conn, 4401);
    conn.userId = ticket.userId;
    if (this.limit === 'onAuth') return this.end(conn, 4429);
    if (this.role(conn.userId) === null) return this.end(conn, 4403);
    conn.stage = 'hello';
  }

  private hello(conn: RoomConnection, bytes: Uint8Array): void {
    let generation: number;
    let rest: Uint8Array;
    try {
      ({ generation, rest } = wire.readGenerationFrame(bytes));
      Y.decodeStateVector(rest);
    } catch {
      return this.end(conn, 4400);
    }
    if (this.limit === 'onHello') return this.end(conn, 4429);
    if (this.dropOnHello) return this.drop(conn);
    if (generation !== this.generation) return this.end(conn, 4409);
    if (this.refetches > 0) {
      this.refetches -= 1;
      return this.end(conn, 4409, 'state_refetch');
    }
    if (this.syncsHeld) {
      conn.helloSeen = true;
      this.heldSyncs.push({ conn, stateVector: rest });
      return;
    }
    this.sync(conn, rest);
  }

  private sync(conn: RoomConnection, stateVector: Uint8Array): void {
    const role = this.role(conn.userId);
    if (role === null) return this.end(conn, 4403);
    conn.stage = 'joined';
    conn.memberRole = role;
    const diff = Y.encodeStateAsUpdate(this.doc, stateVector);
    conn.send(wire.syncFrame(this.generation, wire.ROLE_BYTES[role], Y.encodeStateVector(this.doc), diff));
    for (const other of this.joined()) {
      if (other !== conn && other.presence !== null) conn.send(this.presenceFrame(other));
    }
  }

  holdSync(): void {
    this.syncsHeld = true;
  }

  releaseSync(): void {
    this.syncsHeld = false;
    for (const held of this.heldSyncs.splice(0)) {
      if (held.conn.stage === 'closed') continue;
      this.sync(held.conn, held.stateVector);
      for (const { text, bytes } of held.conn.pending.splice(0)) {
        if ((held.conn.stage as string) !== 'closed') this.handle(held.conn, text, bytes);
      }
    }
  }

  /** The next `times` UPDATEs meet `fault`. */
  nextUpdate(fault: UpdateFault, times = 1): void {
    this.faults.push({ fault, times });
  }

  clearFaults(): void {
    this.faults = [];
  }

  private takeFault(): UpdateFault | undefined {
    const head = this.faults[0];
    if (!head) return undefined;
    head.times -= 1;
    if (head.times <= 0) this.faults.shift();
    return head.fault;
  }

  private update(conn: RoomConnection, bytes: Uint8Array): void {
    let generation: number;
    let rest: Uint8Array;
    try {
      ({ generation, rest } = wire.readGenerationFrame(bytes));
    } catch {
      return this.end(conn, 4400);
    }
    // An empty update is acknowledged for every role, before any check.
    if (rest.length === 2 && rest[0] === 0 && rest[1] === 0) return conn.send(wire.ackFrame(this.generation, this.seq));
    if (conn.memberRole !== 'editor') return this.end(conn, 4403);
    if (generation !== this.generation) return this.end(conn, 4409);
    const fault = this.takeFault();
    if (typeof fault === 'object') return this.end(conn, fault.refuse, fault.error);
    if (fault === 'dropBeforeCommit') return this.drop(conn);
    let changed = false;
    const watch = () => {
      changed = true;
    };
    try {
      if (!this.acceptable(rest)) return this.end(conn, 4400);
      this.doc.on('update', watch);
      Y.applyUpdate(this.doc, rest, 'room');
    } catch {
      return this.end(conn, 4400);
    } finally {
      this.doc.off('update', watch);
    }
    if (changed) {
      this.seq += 1;
      this.fanOut(wire.updateFrame(this.generation, rest), conn);
    }
    if (fault === 'dropAfterCommit') return this.drop(conn);
    const ack = wire.ackFrame(this.generation, this.seq);
    if (this.acksHeld) this.heldAcks.push({ conn, frame: ack });
    else conn.send(ack);
    if (fault === 'dropAfterAck') this.drop(conn);
  }

  /**
   * No clock gap for any client, no Skip over a clock the room does not have, and no deletion of
   * one: the server refuses all three (docs/realtime.md on the order after SYNC). Throws on bytes that do not decode.
   */
  private acceptable(update: Uint8Array): boolean {
    const { structs, ds } = Y.decodeUpdate(update);
    const known = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    const covered = new Map(known);
    const ordered = [...structs].sort((a, b) => a.id.client - b.id.client || a.id.clock - b.id.clock);
    for (const struct of ordered) {
      const end = covered.get(struct.id.client) ?? 0;
      if (struct instanceof Y.Skip) {
        if (struct.id.clock + struct.length > end) return false;
        continue;
      }
      if (struct.id.clock > end) return false;
      covered.set(struct.id.client, Math.max(end, struct.id.clock + struct.length));
    }
    for (const [client, ranges] of ds.clients) {
      for (const range of ranges) {
        if (range.clock + range.len > (covered.get(client) ?? 0)) return false;
      }
    }
    return true;
  }

  holdAcks(): void {
    this.acksHeld = true;
  }

  /** Sends the oldest held ACKs; with no count, all of them, and holds no more. */
  releaseAcks(count?: number): void {
    if (count === undefined) this.acksHeld = false;
    for (const held of this.heldAcks.splice(0, count ?? this.heldAcks.length)) held.conn.send(held.frame);
  }

  /** An ACK nobody asked for. */
  strayAck(conn: RoomConnection = this.last()): void {
    conn.send(wire.ackFrame(this.generation, 999));
  }

  private fanOut(frame: Uint8Array, except?: RoomConnection): void {
    for (const conn of this.joined()) {
      if (conn !== except) conn.send(frame);
    }
  }

  // --- what other people do

  /** Another person's committed edit. */
  edit(change: (fragment: Y.XmlFragment) => void): void {
    const updates: Uint8Array[] = [];
    const watch = (update: Uint8Array) => updates.push(update);
    this.doc.on('update', watch);
    this.doc.transact(() => change(fragmentOf(this.doc)), 'room');
    this.doc.off('update', watch);
    for (const update of updates) this.fanOut(wire.updateFrame(this.generation, update));
  }

  /** A new generation holding `state`, counted from 0; every socket of the old one is closed 4409. */
  restore(state: Uint8Array): void {
    const next = serverDoc();
    Y.applyUpdate(next, state);
    this.doc = next;
    this.generation += 1;
    this.seq = 0;
    this.heldAcks = [];
    // A socket that has sent no HELLO names no generation yet, so it stays.
    const old = this.live().filter((conn) => conn.stage === 'joined' || conn.helloSeen);
    // Everyone goes at once, so nobody is told that the others left.
    for (const conn of old) conn.hadPresence = false;
    for (const conn of old) this.end(conn, 4409);
  }

  private relayAwareness(conn: RoomConnection, bytes: Uint8Array): void {
    const payload = bytes.slice(1);
    let state: unknown = null;
    if (payload.length > 0) {
      if (payload.length > MAX_AWARENESS) return this.end(conn, 4400);
      try {
        state = JSON.parse(wire.fromUtf8(payload)) as unknown;
      } catch {
        return this.end(conn, 4400);
      }
      if (typeof state !== 'object' || state === null || Array.isArray(state)) return this.end(conn, 4400);
    }
    conn.presence = state;
    conn.hadPresence ||= state !== null;
    this.fanOut(this.presenceFrame(conn), conn);
  }

  private presenceFrame(conn: RoomConnection): Uint8Array {
    const { id: connId, userId, presence: state } = conn;
    const peer = { connId, userId, displayName: nameOf(userId), role: conn.memberRole, state };
    return wire.jsonFrame(wire.TAG.awareness, peer);
  }

  /** A member's socket ended: the others learn it, if they ever saw its presence. */
  left(conn: RoomConnection): void {
    if (!conn.hadPresence) return;
    conn.hadPresence = false;
    conn.presence = null;
    this.fanOut(this.presenceFrame(conn), conn);
  }

  awareness(peer: unknown): void {
    this.fanOut(wire.jsonFrame(wire.TAG.awareness, peer));
  }

  comment(threadId: string, change: 'created' | 'updated' | 'deleted'): void {
    const frame = wire.jsonFrame(wire.TAG.comments, { threadId, change });
    for (const conn of this.joined()) {
      if (conn.memberRole !== 'viewer') conn.send(frame);
    }
  }
}
