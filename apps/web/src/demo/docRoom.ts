// One open document of the demo: its Y.Doc, members, updates and presence.
// Brings yjs and the codec, so only the document socket imports it, and lazily.
//
// Not in the demo (one browser holds the whole demo):
// - frame and byte rate budgets (60 frames/s)
// - 100 ms presence throttle
// - room and memory caps
// - 4413 update_too_costly and 1013 for a busy server
import * as Y from 'yjs';
import { type DocCodec, loadDocCodec } from '../lib/docCodec';
import { refusalIn } from './docRules';
import {
  type DemoCommentChange,
  type DemoDocMember,
  type DemoDocRole,
  type DemoDocRoomHandle,
  docRoleFor,
} from './docSockets';
import type { DemoStore } from './store';

export const TAG = { hello: 0x01, sync: 0x02, update: 0x03, ack: 0x04, awareness: 0x05, error: 0x06, comments: 0x07 } as const;
const ROLE_BYTES: Record<DemoDocRole, number> = { viewer: 0, commenter: 1, editor: 2 };
const MAX_AWARENESS_BYTES = 4096;
const MAX_VARUINT_BYTES = 8;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function encodeVarUint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= 128) {
    out.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}

function readVarUint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let scale = 1;
  const limit = Math.min(bytes.length, offset + MAX_VARUINT_BYTES);
  for (let i = offset; i < limit; i += 1) {
    const byte = bytes[i];
    // Arithmetic avoids 32-bit truncation for safe-integer generations and sequences.
    value += (byte % 128) * scale;
    if (!Number.isSafeInteger(value)) return null;
    if (byte < 128) return { value, next: i + 1 };
    scale *= 128;
  }
  return null;
}

function concatFrame(tag: number, header: number[], payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + header.length + payload.length);
  out[0] = tag;
  out.set(header, 1);
  out.set(payload, 1 + header.length);
  return out;
}

function syncFrame(generation: number, role: DemoDocRole, stateVector: Uint8Array, diff: Uint8Array): Uint8Array {
  const header = [...encodeVarUint(generation), ROLE_BYTES[role], ...encodeVarUint(stateVector.length)];
  const payload = new Uint8Array(stateVector.length + diff.length);
  payload.set(stateVector, 0);
  payload.set(diff, stateVector.length);
  return concatFrame(TAG.sync, header, payload);
}

function updateFrame(generation: number, update: Uint8Array): Uint8Array {
  return concatFrame(TAG.update, encodeVarUint(generation), update);
}

function ackFrame(generation: number, seq: number): Uint8Array {
  return concatFrame(TAG.ack, [...encodeVarUint(generation), ...encodeVarUint(seq)], new Uint8Array(0));
}

function jsonFrame(tag: number, body: unknown): Uint8Array {
  return concatFrame(tag, [], utf8Encoder.encode(JSON.stringify(body)));
}

/**
 * The server is yrs, which keeps formats as they arrive. A plain Y.Doc runs formatting cleanup on
 * remote transactions, which would leave the room holding something no member holds.
 */
function createServerDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    (transaction as unknown as { _needFormattingCleanup: boolean })._needFormattingCleanup = false;
  });
  return doc;
}

/**
 * Rejects clock gaps, Skips over clocks the room lacks, and deletions of clocks the room lacks.
 * Throws if `update` does not decode.
 */
function hasValidClocks(doc: Y.Doc, update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  const covered = new Map(Y.decodeStateVector(Y.encodeStateVector(doc)));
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

/** The client ids under which `update` adds something the room does not hold. */
function writingClients(doc: Y.Doc, update: Uint8Array): Set<number> {
  const known = Y.decodeStateVector(Y.encodeStateVector(doc));
  const clients = new Set<number>();
  for (const struct of Y.decodeUpdate(update).structs) {
    if (struct instanceof Y.Skip) continue;
    if (struct.id.clock + struct.length > (known.get(struct.id.client) ?? 0)) clients.add(struct.id.client);
  }
  return clients;
}

export interface RoomPeer extends DemoDocMember {
  readonly connId: string;
  readonly displayName: string;
  sendFrame(bytes: Uint8Array): void;
  setJoined(role: DemoDocRole, generation: number): void;
}

interface MemberState {
  readonly peer: RoomPeer;
  role: DemoDocRole;
  presence: Record<string, unknown> | null;
  hadPresence: boolean;
}

export class DemoRoom implements DemoDocRoomHandle {
  readonly assetId: string;
  readonly generation: number;

  private readonly store: DemoStore;
  private readonly codec: DocCodec;
  private readonly doc: Y.Doc;
  private readonly members = new Map<RoomPeer, MemberState>();
  private readonly blobAllowed: (blobId: string) => boolean;
  /** Who first wrote under a client id while this room was open. */
  private readonly writers = new Map<number, string>();
  private scratch: Y.Doc | null = null;
  private touched = new Set<number>();
  private seq = 0;
  private dropped = false;

  constructor(store: DemoStore, assetId: string, codec: DocCodec) {
    this.store = store;
    this.assetId = assetId;
    this.codec = codec;
    const record = store.docVersions.documentOf(assetId);
    this.generation = record.generation;
    this.doc = createServerDoc();
    if (record.state.length > 0) {
      Y.applyUpdate(this.doc, record.state);
    }
    const assetOrgId = store.workspace.assets.get(assetId)?.orgId ?? null;
    this.blobAllowed = (blobId) => {
      if (assetOrgId === null) return false;
      const blob = store.chat.blobs.get(blobId);
      return blob !== undefined && blob.orgId === assetOrgId;
    };
  }

  /**
   * Decodes and validates HELLO. Checks run in the server's order: frame shape (4400), strike ban
   * (4429), generation (4409), access (4403).
   */
  join(peer: RoomPeer, bytes: Uint8Array): boolean {
    if (this.dropped) return false;
    const gen = readVarUint(bytes, 1);
    if (!gen) {
      peer.refuse(4400, 'invalid_request');
      return false;
    }
    const stateVector = bytes.subarray(gen.next);
    try {
      Y.decodeStateVector(stateVector);
    } catch {
      peer.refuse(4400, 'invalid_request');
      return false;
    }
    if (this.store.docVersions.sockets.isBanned(peer.userId, this.assetId)) {
      peer.refuse(4429, 'rate_limited');
      return false;
    }
    const record = this.store.docVersions.documents.get(this.assetId);
    const liveGeneration = record ? record.generation : this.generation;
    if (gen.value !== this.generation || gen.value !== liveGeneration) {
      peer.refuse(4409, 'conflict');
      return false;
    }
    const role = docRoleFor(this.store, peer.orgId, peer.userId, this.assetId);
    if (role === null) {
      peer.refuse(4403, 'permission_denied');
      return false;
    }
    const state: MemberState = { peer, role, presence: null, hadPresence: false };
    this.members.set(peer, state);
    peer.setJoined(role, this.generation);
    const diff = Y.encodeStateAsUpdate(this.doc, stateVector);
    peer.sendFrame(syncFrame(this.generation, role, Y.encodeStateVector(this.doc), diff));
    for (const other of this.members.values()) {
      if (other.peer !== peer && other.presence !== null) {
        peer.sendFrame(this.presenceFrame(other));
      }
    }
    return true;
  }

  handleFrame(peer: RoomPeer, bytes: Uint8Array): void {
    const member = this.members.get(peer);
    if (!member) return;
    if (bytes.length === 0) {
      peer.refuse(4400, 'invalid_request');
      return;
    }
    const tag = bytes[0];
    if (tag === TAG.update) {
      this.handleUpdate(member, bytes);
    } else if (tag === TAG.awareness) {
      this.handleAwareness(member, bytes.subarray(1));
    } else {
      peer.refuse(4400, 'invalid_request');
    }
  }

  lowerRole(peer: RoomPeer, role: DemoDocRole): void {
    const member = this.members.get(peer);
    if (member) member.role = role;
  }

  leave(peer: RoomPeer): void {
    const member = this.members.get(peer);
    if (!member) return;
    this.members.delete(peer);
    if (member.hadPresence) {
      member.hadPresence = false;
      member.presence = null;
      this.fanOut(this.presenceFrame(member), peer);
    }
    if (this.members.size === 0) {
      this.drop();
    }
  }

  commentChanged(threadId: string, change: DemoCommentChange): void {
    if (this.dropped) return;
    const frame = jsonFrame(TAG.comments, { threadId, change });
    for (const member of this.members.values()) {
      if (member.role !== 'viewer') {
        member.peer.sendFrame(frame);
      }
    }
  }

  closeForRestore(): void {
    const peers = [...this.members.values()];
    this.members.clear();
    // Everyone goes together on restore, so nobody receives leave announcements for the others.
    for (const member of peers) {
      member.hadPresence = false;
      member.presence = null;
    }
    this.drop();
    for (const member of peers) {
      member.peer.refuse(4409, 'conflict');
    }
  }

  drop(): void {
    if (this.dropped) return;
    this.dropped = true;
    this.store.docVersions.sockets.clearRoom(this.assetId, this);
    this.resetScratch();
    this.doc.destroy();
  }

  private handleUpdate(member: MemberState, bytes: Uint8Array): void {
    const gen = readVarUint(bytes, 1);
    if (!gen || gen.next >= bytes.length) {
      member.peer.refuse(4400, 'invalid_request');
      return;
    }
    const update = bytes.subarray(gen.next);
    // An empty update is acknowledged for every role, before role or generation checks.
    if (update.length === 2 && update[0] === 0 && update[1] === 0) {
      member.peer.sendFrame(ackFrame(this.generation, this.seq));
      return;
    }
    if (member.role !== 'editor') {
      member.peer.refuse(4403, 'permission_denied');
      return;
    }
    const record = this.store.docVersions.documents.get(this.assetId);
    if (gen.value !== this.generation || (record && record.generation !== this.generation)) {
      member.peer.refuse(4409, 'conflict');
      return;
    }
    const clients = this.checkUpdate(update, member.peer.userId);
    if (clients === null) {
      member.peer.refuse(4400, 'invalid_request');
      return;
    }
    let changed = false;
    const watch = () => {
      changed = true;
    };
    this.doc.on('update', watch);
    try {
      Y.applyUpdate(this.doc, update, 'room');
    } catch {
      this.resetScratch();
      member.peer.refuse(4400, 'invalid_request');
      return;
    } finally {
      this.doc.off('update', watch);
    }
    for (const client of clients) this.writers.set(client, member.peer.userId);
    if (changed) {
      this.seq += 1;
      this.store.docVersions.writeFromRoom(this.assetId, Y.encodeStateAsUpdate(this.doc));
      this.fanOut(updateFrame(this.generation, update), member.peer);
    }
    member.peer.sendFrame(ackFrame(this.generation, this.seq));
  }

  /** The client ids `update` writes under, or null when the room refuses it. */
  private checkUpdate(update: Uint8Array, userId: string): Set<number> | null {
    try {
      if (!hasValidClocks(this.doc, update)) return null;
      const clients = writingClients(this.doc, update);
      for (const client of clients) {
        if ((this.writers.get(client) ?? userId) !== userId) return null;
      }
      this.touched = new Set<number>();
      const scratch = this.getScratch();
      Y.applyUpdate(scratch, update, 'check');
      if (scratch.store.pendingStructs !== null || scratch.store.pendingDs !== null) {
        this.resetScratch();
        return null;
      }
      for (const key of scratch.share.keys()) {
        if (key !== 'default') {
          this.resetScratch();
          return null;
        }
      }
      const root = scratch.share.get('default');
      if (root !== undefined && !(root instanceof Y.XmlFragment)) {
        this.resetScratch();
        return null;
      }
      if (root && this.touched.size > 0) {
        const all = root.toArray();
        if (all.length !== root.length) {
          this.resetScratch();
          return null;
        }
        const blocks: (Y.XmlElement | Y.XmlText)[] = [];
        for (const index of this.touched) {
          if (index < 0 || index >= all.length) continue;
          const block = all[index];
          if (!(block instanceof Y.XmlElement || block instanceof Y.XmlText)) {
            this.resetScratch();
            return null;
          }
          blocks.push(block);
        }
        if (refusalIn(this.codec, blocks, this.blobAllowed) !== null) {
          this.resetScratch();
          return null;
        }
      }
      return clients;
    } catch {
      this.resetScratch();
      return null;
    }
  }

  private getScratch(): Y.Doc {
    if (!this.scratch) {
      const scratch = createServerDoc();
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(this.doc));
      scratch.getXmlFragment('default').observeDeep((events) => {
        this.recordTouched(scratch.getXmlFragment('default'), events);
      });
      this.scratch = scratch;
    }
    return this.scratch;
  }

  private resetScratch(): void {
    if (this.scratch) {
      this.scratch.destroy();
      this.scratch = null;
    }
  }

  private recordTouched(fragment: Y.XmlFragment, events: Y.YEvent<Y.AbstractType<unknown>>[]): void {
    for (const event of events) {
      if (event.path.length > 0 && typeof event.path[0] === 'number') {
        this.touched.add(event.path[0]);
      } else if (event.target === fragment) {
        let index = 0;
        for (const op of event.changes.delta) {
          if (typeof op.retain === 'number') {
            index += op.retain;
          } else if (op.insert !== undefined) {
            const count = Array.isArray(op.insert) ? op.insert.length : 1;
            for (let i = 0; i < count; i += 1) this.touched.add(index + i);
            index += count;
          }
        }
      }
    }
  }

  private handleAwareness(member: MemberState, payload: Uint8Array): void {
    let state: Record<string, unknown> | null = null;
    if (payload.length > 0) {
      if (payload.length > MAX_AWARENESS_BYTES) {
        member.peer.refuse(4400, 'invalid_request');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(utf8Decoder.decode(payload));
      } catch {
        member.peer.refuse(4400, 'invalid_request');
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        member.peer.refuse(4400, 'invalid_request');
        return;
      }
      state = parsed as Record<string, unknown>;
    }
    member.presence = state;
    if (state !== null) member.hadPresence = true;
    this.fanOut(this.presenceFrame(member), member.peer);
  }

  private presenceFrame(member: MemberState): Uint8Array {
    return jsonFrame(TAG.awareness, {
      connId: member.peer.connId,
      userId: member.peer.userId,
      displayName: member.peer.displayName,
      role: member.role,
      state: member.presence,
    });
  }

  private fanOut(frame: Uint8Array, except?: RoomPeer): void {
    for (const member of this.members.values()) {
      if (member.peer !== except) {
        member.peer.sendFrame(frame);
      }
    }
  }
}

export async function loadCodec(): Promise<DocCodec> {
  return loadDocCodec();
}

export function getOrOpenDemoRoom(store: DemoStore, assetId: string, codec: DocCodec): DemoRoom {
  const existing = store.docVersions.sockets.roomOf(assetId);
  if (existing instanceof DemoRoom) return existing;
  const room = new DemoRoom(store, assetId, codec);
  store.docVersions.sockets.setRoom(assetId, room);
  return room;
}
