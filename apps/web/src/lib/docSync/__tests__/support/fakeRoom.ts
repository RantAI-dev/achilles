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
  }

  clientClosed(): void {
    this.closedByClient = true;
    this.stage = 'closed';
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
   * Changes what a person may do; null takes the view away. A live member who lost the view, or
   * dropped below editor, is closed 4403 unless `close` is false.
   */
  setRole(userId: string, role: Role | null, options: { close?: boolean } = {}): void {
    const before = this.role(userId);
    this.roles.set(userId, role);
    const lost = role === null || (before === 'editor' && role !== 'editor');
    if (!lost || options.close === false) return;
    for (const conn of this.live()) {
      if (conn.userId === userId) this.end(conn, 4403);
    }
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
    if (text) return this.end(conn, 4400);
    if (conn.stage === 'hello') {
      // The server reads on after HELLO, so awareness may come before the SYNC has arrived.
      if (conn.helloSeen && bytes[0] === wire.TAG.awareness) return;
      if (bytes[0] !== wire.TAG.hello) return this.end(conn, 4400);
      return this.hello(conn, bytes);
    }
    if (bytes[0] === wire.TAG.update) return this.update(conn, bytes);
    if (bytes[0] === wire.TAG.awareness) return this.relayAwareness(conn, bytes);
    return this.end(conn, 4400);
  }

  private auth(conn: RoomConnection, text: boolean, bytes: Uint8Array): void {
    if (!text) return this.end(conn, 4401);
    const frame = JSON.parse(wire.fromUtf8(bytes)) as { type?: string; ticket?: string };
    const ticket = this.tickets.get(frame.ticket ?? '');
    this.tickets.delete(frame.ticket ?? '');
    if (frame.type !== 'auth' || !ticket || this.now() - ticket.at > TICKET_MS) return this.end(conn, 4401);
    conn.userId = ticket.userId;
    if (this.limit === 'onAuth') return this.end(conn, 4429);
    if (this.role(conn.userId) === null) return this.end(conn, 4403);
    conn.stage = 'hello';
  }

  private hello(conn: RoomConnection, bytes: Uint8Array): void {
    const { generation, rest } = wire.readGenerationFrame(bytes);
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
    const diff = Y.encodeStateAsUpdate(this.doc, stateVector);
    conn.send(wire.syncFrame(this.generation, wire.ROLE_BYTES[role], Y.encodeStateVector(this.doc), diff));
  }

  holdSync(): void {
    this.syncsHeld = true;
  }

  releaseSync(): void {
    this.syncsHeld = false;
    for (const held of this.heldSyncs.splice(0)) {
      if (held.conn.stage !== 'closed') this.sync(held.conn, held.stateVector);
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
    const { generation, rest } = wire.readGenerationFrame(bytes);
    if (generation !== this.generation) return this.end(conn, 4409);
    if (this.role(conn.userId) !== 'editor') return this.end(conn, 4403);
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
    if (changed) this.fanOut(wire.updateFrame(this.generation, rest), conn);
    if (fault === 'dropAfterCommit') return this.drop(conn);
    this.seq += 1;
    const ack = wire.ackFrame(this.generation, this.seq);
    if (this.acksHeld) this.heldAcks.push({ conn, frame: ack });
    else conn.send(ack);
    if (fault === 'dropAfterAck') this.drop(conn);
  }

  /**
   * No clock gap for any client, and no deletion of a clock the room does not have: the server
   * refuses both (docs/realtime.md on the order after SYNC). Throws on bytes that do not decode.
   */
  private acceptable(update: Uint8Array): boolean {
    const { structs, ds } = Y.decodeUpdate(update);
    const known = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    const covered = new Map(known);
    const ordered = [...structs].sort((a, b) => a.id.client - b.id.client || a.id.clock - b.id.clock);
    for (const struct of ordered) {
      if (struct instanceof Y.Skip) continue;
      const end = covered.get(struct.id.client) ?? 0;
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

  /** A new generation holding `state`; every socket is closed 4409. */
  restore(state: Uint8Array): void {
    const next = serverDoc();
    Y.applyUpdate(next, state);
    this.doc = next;
    this.generation += 1;
    this.heldAcks = [];
    for (const conn of this.live()) this.end(conn, 4409);
  }

  private relayAwareness(conn: RoomConnection, bytes: Uint8Array): void {
    const state = bytes.length > 1 ? (JSON.parse(wire.fromUtf8(bytes.slice(1))) as unknown) : null;
    const peer = { connId: conn.id, userId: conn.userId, displayName: conn.userId, role: this.role(conn.userId), state };
    this.fanOut(wire.jsonFrame(wire.TAG.awareness, peer), conn);
  }

  awareness(peer: unknown): void {
    this.fanOut(wire.jsonFrame(wire.TAG.awareness, peer));
  }

  comment(threadId: string, change: 'created' | 'updated' | 'deleted'): void {
    this.fanOut(wire.jsonFrame(wire.TAG.comments, { threadId, change }));
  }
}
