import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseLog } from '../mlog';
import { checkRow, logKeyInfo, openLogObject, parseLogName, sealedData, type LogName } from '../open';
import { SEALED_BASE64, VECTOR } from './vector';
import { pathOf } from './writer';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const sealed = Uint8Array.from(Buffer.from(SEALED_BASE64, 'base64'));
const name: LogName = { org: VECTOR.recordingId, recording: VECTOR.recordingId, fence: VECTOR.fence, seq: VECTOR.seq };
const key = { master: Uint8Array.from(Buffer.from(VECTOR.masterKey, 'hex')), salt: Uint8Array.from(Buffer.from(VECTOR.keySalt, 'hex')) };
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function rule(run: () => unknown): Promise<number> {
  try {
    await run();
  } catch (error) {
    return (error as { rule: number }).rule;
  }
  return 0;
}

describe('a sealed object', () => {
  test('the example of the format opens and parses', async () => {
    expect(hex(logKeyInfo(VECTOR.recordingId))).toBe(VECTOR.info);
    expect(hex(sealedData(name))).toBe(VECTOR.aad);
    expect(sealed.length).toBe(VECTOR.sealedBytes);
    const plain = await openLogObject(sealed, key, name);
    expect(sha(plain)).toBe(VECTOR.plainSha256);
    const log = parseLog(plain);
    expect([log.firstUs, log.lastUs]).toEqual([VECTOR.firstUs, VECTOR.lastUs]);
    expect(log.frames.map((f) => [f.kind, f.keyframe])).toEqual([['audio', false], ['video', true]]);
  });

  test('rule 1: size or hash of the row', async () => {
    const row = { fence: 7, seq: 3, bytes: sealed.length, sha256: sha(sealed), firstUs: 0, lastUs: 0 };
    expect(await rule(() => checkRow(sealed, row))).toBe(0);
    expect(await rule(() => checkRow(sealed, { ...row, bytes: row.bytes + 1 }))).toBe(1);
    expect(await rule(() => checkRow(sealed, { ...row, sha256: sha(new Uint8Array()) }))).toBe(1);
  });

  test('rule 2: too short or another magic', async () => {
    expect(await rule(() => openLogObject(sealed.slice(0, 35), key, name))).toBe(2);
    const other = sealed.slice();
    other[0] = 0x58;
    expect(await rule(() => openLogObject(other, key, name))).toBe(2);
  });

  test('rule 3: wrong key, another place or one changed bit', async () => {
    const wrong = { ...key, master: new Uint8Array(32) };
    expect(await rule(() => openLogObject(sealed, wrong, name))).toBe(3);
    expect(await rule(() => openLogObject(sealed, key, { ...name, seq: name.seq + 1 }))).toBe(3);
    expect(await rule(() => openLogObject(sealed, key, { ...name, fence: name.fence + 1 }))).toBe(3);
    const flipped = sealed.slice();
    flipped[40]! ^= 1;
    expect(await rule(() => openLogObject(flipped, key, name))).toBe(3);
    expect(await rule(() => openLogObject(sealed.slice(0, -1), key, name))).toBe(3);
  });

  test('the name gives recording, fence and sequence number', () => {
    expect(parseLogName(`bucket/${pathOf(name)}`)).toEqual(name);
    expect(parseLogName(`${pathOf(name)}.bak`)).toBeNull();
    expect(parseLogName('blobs/0001.mlog')).toBeNull();
  });
});
