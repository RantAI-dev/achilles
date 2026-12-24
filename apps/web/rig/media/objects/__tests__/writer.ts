/** A writer of small made-up logs, written from the format and not from the reader. */
import { createHash } from 'node:crypto';
import { logKey, sealedData, type LogKey, type LogName } from '../open';

export const US = 1_798_113_600_000_000;
export const RECORDING = '019b5000-0000-7000-8000-000000000001';
export const ORG = '019b5000-0000-7000-8000-0000000000ff';
export const ANA = '019b5000-0000-7000-8000-0000000000aa';
export const BEN = '019b5000-0000-7000-8000-0000000000bb';
export const KEY: LogKey = { master: Uint8Array.from({ length: 32 }, (_, i) => i), salt: Uint8Array.from({ length: 32 }, (_, i) => 32 + i) };

export const person = (id: string, conn: string, name: string) => ({ id, conn, name });
export const ana = person(ANA, 'PA_ana', 'Ana Putri');
export const ben = person(BEN, 'PA_ben', 'Ben Hartono');
export const mic = (n: number, of: string) => ({ n, person: of, kind: 'audio', source: 'microphone', muted: false });
export const cam = (n: number, of: string) => ({ n, person: of, kind: 'video', source: 'camera', muted: false });

export function record(type: number, payload: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32LE(payload.length + 1, 0);
  head[4] = type;
  return Buffer.concat([head, payload]);
}

export const json = (value: unknown): Buffer => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));

export function stateOf(over: Record<string, unknown> = {}) {
  return { us: US, clock: { offsetUs: 0, errUs: 400 }, connected: true, people: [ana], tracks: [mic(1, ANA), cam(2, ANA)], speakers: [], ...over };
}

export const state = (over: Record<string, unknown> = {}): Buffer => record(1, json(stateOf(over)));
export const event = (us: number, e: string, fields: Record<string, unknown> = {}): Buffer => record(2, json({ us, e, ...fields }));

/** The rtp goes with the time unless the test says otherwise. */
export function frame(n: number, flags: number, us: number, data: Uint8Array, rtp = Math.round((us - US) * 0.09) >>> 0): Buffer {
  const head = Buffer.alloc(15);
  head.writeUInt16LE(n, 0);
  head[2] = flags;
  head.writeUInt32LE(rtp, 3);
  head.writeBigUInt64LE(BigInt(us), 7);
  return record(3, Buffer.concat([head, data]));
}

export function report(n: number, us: number): Buffer {
  const payload = Buffer.alloc(22);
  payload.writeUInt16LE(n, 0);
  payload.writeBigUInt64LE(BigInt(us), 14);
  return record(4, payload);
}

/** An Opus packet of 20 ms. `mark` lets a made-up decoder tell packets apart. */
export const sound = (mark = 0): Buffer => Buffer.from([0x78, mark, 0]);

/** The head of a 640x360 VP8 picture, a keyframe or not. */
export function picture(keyframe: boolean, mark = 0): Buffer {
  const head = Buffer.from([keyframe ? 0x10 : 0x11, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x68, 0x01]);
  return Buffer.concat([head, Buffer.from([mark])]);
}

export function plainLog(...records: Uint8Array[]): Buffer {
  const body = Buffer.concat([Buffer.from('ACHLOG01'), ...records]);
  return Buffer.concat([body, createHash('sha256').update(body).digest()]);
}

export function objectName(seq: number, fence = 1, recording = RECORDING): LogName {
  return { org: ORG, recording, fence, seq };
}

export function pathOf({ org, recording, fence, seq }: LogName): string {
  return `recording-logs/${org}/${recording}/${String(fence).padStart(10, '0')}-${String(seq).padStart(6, '0')}.mlog`;
}

export async function seal(plain: Uint8Array, name: LogName, key: LogKey = KEY): Promise<Buffer> {
  const nonce = createHash('sha256').update(plain).digest().subarray(0, 12);
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: new Uint8Array(nonce), additionalData: new Uint8Array(sealedData(name)) },
    await logKey(key, name.recording, 'encrypt'),
    new Uint8Array(plain),
  );
  return Buffer.concat([Buffer.from('ACHLOGE1'), nonce, Buffer.from(sealed)]);
}
