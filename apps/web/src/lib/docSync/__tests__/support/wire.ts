// The document socket's bytes, written a second time on purpose: the fake and the tests must not
// share the client's own encoder, or a shared mistake would hide.

export const TAG = { hello: 1, sync: 2, update: 3, ack: 4, awareness: 5, error: 6, comments: 7, role: 8 } as const;
export const ROLE_BYTES = { viewer: 0, commenter: 1, editor: 2 } as const;

const utf8 = new TextEncoder();
const text = new TextDecoder();

export const toUtf8 = (value: string): Uint8Array => utf8.encode(value);
export const fromUtf8 = (bytes: Uint8Array): string => text.decode(bytes);

export function varuint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= 128) {
    out.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}

export function readVaruint(bytes: Uint8Array, at: number): { value: number; next: number } {
  let value = 0;
  let scale = 1;
  for (let i = at; i < bytes.length; i += 1) {
    value += (bytes[i] % 128) * scale;
    scale *= 128;
    if (bytes[i] < 128) return { value, next: i + 1 };
  }
  throw new Error('cut varuint');
}

export function bytesOf(...parts: (number[] | Uint8Array)[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export const helloFrame = (generation: number, stateVector: Uint8Array) => bytesOf([TAG.hello], varuint(generation), stateVector);
export const updateFrame = (generation: number, update: Uint8Array) => bytesOf([TAG.update], varuint(generation), update);
export const ackFrame = (generation: number, seq: number) => bytesOf([TAG.ack], varuint(generation), varuint(seq));
export const jsonFrame = (tag: number, body: unknown) => bytesOf([tag], toUtf8(JSON.stringify(body)));
export const roleFrame = (role: number) => bytesOf([TAG.role], [role]);

export function syncFrame(generation: number, role: number, stateVector: Uint8Array, diff: Uint8Array): Uint8Array {
  return bytesOf([TAG.sync], varuint(generation), [role], varuint(stateVector.length), stateVector, diff);
}

/** `[tag][varuint generation][rest]`, as HELLO and UPDATE are. */
export function readGenerationFrame(frame: Uint8Array): { generation: number; rest: Uint8Array } {
  const { value, next } = readVaruint(frame, 1);
  return { generation: value, rest: frame.slice(next) };
}

export function readSync(frame: Uint8Array) {
  const generation = readVaruint(frame, 1);
  const role = frame[generation.next];
  const length = readVaruint(frame, generation.next + 1);
  const end = length.next + length.value;
  return { generation: generation.value, role, stateVector: frame.slice(length.next, end), diff: frame.slice(end) };
}
