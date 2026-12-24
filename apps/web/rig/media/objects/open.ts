/**
 * The stored form of a log object: `ACHLOGE1`, a nonce, AES-256-GCM over the plain object, the tag.
 * The associated data binds it to its recording, fence and sequence number.
 */
import { createHash } from 'node:crypto';
import { Refusal } from './refusal';

export const SEALED_MAGIC = 'ACHLOGE1';
const MAX_SEALED = 64 * 1024 * 1024;
const OVERHEAD = 36;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const NAME = new RegExp(`(?:^|/)recording-logs/(${UUID})/(${UUID})/(\\d{10})-(\\d{6})\\.mlog$`);

export interface LogName {
  org: string;
  recording: string;
  fence: number;
  seq: number;
}

export interface LogKey {
  master: Uint8Array;
  salt: Uint8Array;
}

/** What the database holds about a counted object. */
export interface Row {
  fence: number;
  seq: number;
  bytes: number;
  sha256: string;
  firstUs: number;
  lastUs: number;
}

export function parseLogName(path: string): LogName | null {
  const found = NAME.exec(path);
  if (!found) return null;
  return { org: found[1]!, recording: found[2]!, fence: Number(found[3]), seq: Number(found[4]) };
}

export function uuidBytes(id: string): Uint8Array {
  return Uint8Array.from(Buffer.from(id.replaceAll('-', ''), 'hex'));
}

/** The byte form of `info` lives here and nowhere else. */
export function logKeyInfo(recording: string): Uint8Array {
  return Uint8Array.from(Buffer.concat([Buffer.from('achilles/recording-log/v1', 'ascii'), uuidBytes(recording)]));
}

export function sealedData(name: LogName): Uint8Array {
  const data = Buffer.alloc(36);
  data.write(SEALED_MAGIC, 0, 'ascii');
  data.set(uuidBytes(name.recording), 8);
  data.writeBigUInt64BE(BigInt(name.fence), 24);
  data.writeUInt32BE(name.seq, 32);
  return Uint8Array.from(data);
}

export async function logKey(key: LogKey, recording: string, use: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const master = await crypto.subtle.importKey('raw', new Uint8Array(key.master), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(key.salt), info: new Uint8Array(logKeyInfo(recording)) },
    master,
    { name: 'AES-GCM', length: 256 },
    false,
    [use],
  );
}

/** Rule 1. */
export function checkRow(sealed: Uint8Array, row: Row): void {
  if (sealed.length !== row.bytes) throw new Refusal(1, 0, `size differs from the row, ${row.bytes} expected`);
  const sha = createHash('sha256').update(sealed).digest('hex');
  if (sha !== row.sha256.toLowerCase()) throw new Refusal(1, 0, 'SHA-256 differs from the row');
}

/** Rules 2 and 3. */
export async function openLogObject(sealed: Uint8Array, key: LogKey, name: LogName): Promise<Uint8Array> {
  if (sealed.length < OVERHEAD) throw new Refusal(2, 0, 'shorter than 36 bytes');
  if (sealed.length > MAX_SEALED) throw new Refusal(2, 0, 'longer than 64 MiB');
  if (Buffer.from(sealed.subarray(0, 8)).toString('latin1') !== SEALED_MAGIC) throw new Refusal(2, 0, 'not a sealed log');
  const aes = await logKey(key, name.recording, 'decrypt');
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(sealed.subarray(8, 20)), additionalData: new Uint8Array(sealedData(name)), tagLength: 128 },
      aes,
      new Uint8Array(sealed.subarray(20)),
    );
    return new Uint8Array(plain);
  } catch {
    throw new Refusal(3, 20, 'the tag does not fit: wrong key, recording, fence or sequence number, or changed bytes');
  }
}
