// The binary frames of the document socket (docs/realtime.md, "Document socket").
import type { DocRole, PeerAwareness, ServerFrame } from './types';

const TAG_HELLO = 0x01;
const TAG_SYNC = 0x02;
const TAG_UPDATE = 0x03;
const TAG_ACK = 0x04;
const TAG_AWARENESS = 0x05;
const TAG_ERROR = 0x06;
const TAG_COMMENTS = 0x07;
const TAG_ROLE = 0x08;

const MAX_AWARENESS_BYTES = 4096;
const MAX_VARUINT_BYTES = 8;
const ROLES_BY_BYTE: readonly DocRole[] = ['viewer', 'commenter', 'editor'];
const ROLE_SET: ReadonlySet<string> = new Set(ROLES_BY_BYTE);
const COMMENT_CHANGES: ReadonlySet<string> = new Set(['created', 'updated', 'deleted']);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeVarUint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= 128) {
    out.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}

export function decodeVarUint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let scale = 1;
  const limit = Math.min(bytes.length, offset + MAX_VARUINT_BYTES);
  for (let i = offset; i < limit; i += 1) {
    const byte = bytes[i];
    // Use arithmetic instead of bit shifts so 53-bit generations and sequences stay exact.
    value += (byte % 128) * scale;
    if (!Number.isSafeInteger(value)) return null;
    if (byte < 128) return { value, next: i + 1 };
    scale *= 128;
  }
  return null;
}

export function concatFrame(tag: number, header: number[], payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + header.length + payload.length);
  out[0] = tag;
  out.set(header, 1);
  out.set(payload, 1 + header.length);
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function encodeAuth(ticket: string): string {
  return JSON.stringify({ type: 'auth', ticket });
}

export function encodeHello(generation: number, stateVector: Uint8Array): Uint8Array {
  return concatFrame(TAG_HELLO, encodeVarUint(generation), stateVector);
}

export function encodeUpdate(generation: number, update: Uint8Array): Uint8Array {
  return concatFrame(TAG_UPDATE, encodeVarUint(generation), update);
}

/** Null clears the caret. Answers null for a state the server would refuse for its length. */
export function encodeAwareness(state: Record<string, unknown> | null): Uint8Array | null {
  if (state === null) return Uint8Array.of(TAG_AWARENESS);
  const payload = textEncoder.encode(JSON.stringify(state));
  if (payload.length > MAX_AWARENESS_BYTES) return null;
  return concatFrame(TAG_AWARENESS, [], payload);
}

function decodeSync(bytes: Uint8Array): ServerFrame | null {
  const generation = decodeVarUint(bytes, 1);
  if (!generation || generation.next >= bytes.length) return null;
  const role = ROLES_BY_BYTE[bytes[generation.next]];
  if (!role) return null;
  const length = decodeVarUint(bytes, generation.next + 1);
  if (!length) return null;
  const vectorEnd = length.next + length.value;
  // Even an empty update has bytes, so nothing after the vector means a cut frame.
  if (vectorEnd >= bytes.length) return null;
  return {
    type: 'sync',
    generation: generation.value,
    role,
    stateVector: bytes.slice(length.next, vectorEnd),
    diff: bytes.slice(vectorEnd),
  };
}

function decodeAwareness(payload: Uint8Array): ServerFrame | null {
  const obj = parseJsonObject(payload);
  if (!obj) return null;
  const { connId, userId, displayName, role, state } = obj;
  if (typeof connId !== 'string' || typeof userId !== 'string' || typeof displayName !== 'string') {
    return null;
  }
  if (typeof role !== 'string' || !ROLE_SET.has(role)) return null;
  if (state !== null && !isPlainObject(state)) return null;
  const peer: PeerAwareness = {
    connId,
    userId,
    displayName,
    role: role as DocRole,
    state: state as Record<string, unknown> | null,
  };
  return { type: 'awareness', peer };
}

function decodeError(payload: Uint8Array): ServerFrame | null {
  const obj = parseJsonObject(payload);
  if (!obj || typeof obj.code !== 'string') return null;
  return { type: 'error', code: obj.code };
}

function decodeComments(payload: Uint8Array): ServerFrame | null {
  const obj = parseJsonObject(payload);
  if (!obj || typeof obj.threadId !== 'string' || typeof obj.change !== 'string') return null;
  if (!COMMENT_CHANGES.has(obj.change)) return null;
  return {
    type: 'comments',
    threadId: obj.threadId,
    change: obj.change as 'created' | 'updated' | 'deleted',
  };
}

function decodeRole(payload: Uint8Array): ServerFrame | null {
  const role = payload.length === 1 ? ROLES_BY_BYTE[payload[0]] : undefined;
  return role ? { type: 'role', role } : null;
}

export function decodeServerFrame(data: ArrayBuffer): ServerFrame | null {
  try {
    const bytes = new Uint8Array(data);
    if (bytes.length === 0) return null;
    const tag = bytes[0];
    if (tag === TAG_SYNC) return decodeSync(bytes);
    if (tag === TAG_UPDATE) {
      const generation = decodeVarUint(bytes, 1);
      if (!generation || generation.next >= bytes.length) return null;
      return { type: 'update', generation: generation.value, update: bytes.slice(generation.next) };
    }
    if (tag === TAG_ACK) {
      const generation = decodeVarUint(bytes, 1);
      if (!generation) return null;
      const seq = decodeVarUint(bytes, generation.next);
      if (!seq || seq.next !== bytes.length) return null;
      return { type: 'ack', generation: generation.value, seq: seq.value };
    }
    if (tag === TAG_AWARENESS) return decodeAwareness(bytes.subarray(1));
    if (tag === TAG_ERROR) return decodeError(bytes.subarray(1));
    if (tag === TAG_COMMENTS) return decodeComments(bytes.subarray(1));
    if (tag === TAG_ROLE) return decodeRole(bytes.subarray(1));
    return null;
  } catch {
    return null;
  }
}
