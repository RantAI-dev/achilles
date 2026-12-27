/**
 * The bytes of an MP4 that no track refers to. A decoder never looks at them, so a second file, a
 * box of its own or a longer media data box could hold anyone.
 */
import type { Packet } from './packets';

/** The most a box may take when nothing in it says how much it needs. Free space may be of any size, but all zero. */
const SMALL = 4096;
const HOLDS_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf', 'mfra']);
const PLAIN = new Set([
  'ftyp', 'styp', 'mvhd', 'tkhd', 'mdhd', 'hdlr', 'elng', 'vmhd', 'smhd', 'hmhd', 'sthd', 'nmhd', 'gmhd', 'dref', 'stsd', 'cslg', 'mehd',
  'trex', 'leva', 'mfhd', 'tfhd', 'tfdt', 'mfro', 'udta', 'meta', 'tref', 'load', 'iods', 'sdtp', 'sgpd',
]);
const AT_THE_TOP = new Set(['ftyp', 'styp', 'moov', 'mdat', 'moof', 'mfra', 'sidx']);
const FREE = new Set(['free', 'skip', 'wide']);
const MAY_REPEAT = new Set(['trak', 'traf', 'trun', 'trex', 'tfra', 'moof', 'mdat', 'sidx', 'sbgp', 'sgpd', ...FREE]);

/** The size a table needs for the entries it counts, read from the first bytes of the box. */
const TABLES: Record<string, (box: Buffer) => number> = {
  stts: (b) => 16 + 8 * b.readUInt32BE(12),
  ctts: (b) => 16 + 8 * b.readUInt32BE(12),
  stsc: (b) => 16 + 12 * b.readUInt32BE(12),
  stco: (b) => 16 + 4 * b.readUInt32BE(12),
  co64: (b) => 16 + 8 * b.readUInt32BE(12),
  stss: (b) => 16 + 4 * b.readUInt32BE(12),
  stsz: (b) => 20 + (b.readUInt32BE(12) === 0 ? 4 * b.readUInt32BE(16) : 0),
  elst: (b) => 16 + (b[8] === 1 ? 20 : 12) * b.readUInt32BE(12),
  sbgp: (b) => (b[8] === 1 ? 24 + 8 * b.readUInt32BE(20) : 20 + 8 * b.readUInt32BE(16)),
  trun: (b) => 24 + 16 * b.readUInt32BE(12),
  sidx: (b) => (b[8] === 1 ? 40 + 12 * b.readUInt16BE(38) : 32 + 12 * b.readUInt16BE(30)),
  tfra: (b) => 24 + 28 * b.readUInt32BE(20),
};

interface Seen {
  problems: string[];
  data: { from: number; to: number }[];
  /** Samples the tables and fragments count. */
  samples: number;
}

function walk(bytes: Buffer, from: number, to: number, depth: number, seen: Seen): void {
  const here = new Set<string>();
  for (let at = from; at < to; ) {
    let size = to - at >= 8 ? bytes.readUInt32BE(at) : -1;
    let head = 8;
    if (size === 1 && to - at >= 16) {
      size = Number(bytes.readBigUInt64BE(at + 8));
      head = 16;
    } else if (size === 0) size = to - at;
    if (size < head || at + size > to) {
      seen.problems.push(`${to - at} bytes after the last box, at offset ${at}, that are no box`);
      return;
    }
    const type = bytes.toString('latin1', at + 4, at + 8);
    const payload = bytes.subarray(at + head, at + size);
    if (FREE.has(type)) {
      if (payload.some((b) => b !== 0)) seen.problems.push(`free space at offset ${at} is not all zero`);
    } else {
      const known = HOLDS_BOXES.has(type) || PLAIN.has(type) || Object.hasOwn(TABLES, type) || type === 'mdat';
      if (!known || (depth === 0 && !AT_THE_TOP.has(type)) || (depth > 0 && type === 'mdat') || depth > 8) {
        seen.problems.push(`an unknown box at offset ${at}: ${size} bytes that are not looked at`);
      } else {
        if (here.has(type) && !MAY_REPEAT.has(type)) {
          seen.problems.push(depth === 0 ? `a second ${type} box at offset ${at}` : `a ${type} box appears twice, at offset ${at}`);
        }
        here.add(type);
        look(bytes, { type, at, head, size }, depth, seen);
      }
    }
    at += size;
  }
}

function look(bytes: Buffer, box: { type: string; at: number; head: number; size: number }, depth: number, seen: Seen): void {
  const { type, at, head, size } = box;
  if (type === 'mdat') {
    seen.data.push({ from: at + head, to: at + size });
    return;
  }
  if (HOLDS_BOXES.has(type)) {
    walk(bytes, at + head, at + size, depth + 1, seen);
    return;
  }
  // A box too short for its count reads zeros there, and a table never has a long size.
  const front = Buffer.alloc(40);
  bytes.copy(front, 0, at, at + Math.min(size, front.length));
  const table = Object.hasOwn(TABLES, type);
  if (size > (table ? TABLES[type]!(front) : SMALL) || (table && head !== 8)) {
    seen.problems.push(`the ${type} box at offset ${at} holds more than its entries need`);
  }
  if (type === 'stsz') seen.samples += front.readUInt32BE(16);
  if (type === 'trun') seen.samples += front.readUInt32BE(12);
}

/** How many bytes of the range no packet covers. */
function uncovered({ from, to }: { from: number; to: number }, packets: Packet[]): number {
  let covered = from;
  let missing = 0;
  for (const { pos, size } of packets) {
    if (pos + size <= covered || pos >= to) continue;
    if (pos > covered) missing += pos - covered;
    covered = Math.min(to, pos + size);
  }
  return missing + (to - covered);
}

/** `packets` are all samples the decoder read, or null when it read none. */
export function mp4Problems(bytes: Uint8Array, packets: Packet[] | null): string[] {
  const whole = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seen: Seen = { problems: [], data: [], samples: 0 };
  walk(whole, 0, whole.length, 0, seen);
  if (packets) {
    const sorted = [...packets].sort((a, b) => a.pos - b.pos);
    for (const range of seen.data) {
      const missing = uncovered(range, sorted);
      if (missing > 0) seen.problems.push(`${missing} bytes of media data at offset ${range.from} belong to no sample`);
    }
    if (seen.samples !== packets.length) seen.problems.push(`${seen.samples} samples in the tables, ${packets.length} packets read`);
  }
  return seen.problems;
}
