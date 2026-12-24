/**
 * The bytes of a WebM that no track refers to: a second file behind the segment, an element of its
 * own, void space with something in it, or a block the reader of the file leaves out.
 */

/** The most an element may take when nothing says how much it needs, and all void space. */
const SMALL = 4096;
const VOID = 0xec;
const CRC = 0xbf;

/** `frames` marks the elements that hold frames, a string an element that holds others. */
type Rule = 'frames' | { holds: string } | { most: number; times?: number };

const few = { most: SMALL, times: 2 };

const INSIDE: Record<string, Record<number, Rule>> = {
  file: { 0x1a45dfa3: { most: SMALL, times: 1 }, 0x18538067: { holds: 'segment' } },
  segment: {
    0x114d9b74: few, // seek head
    0x1549a966: few, // info
    0x1654ae6b: few, // tracks
    0x1254c367: few, // tags
    0x1043a770: few, // chapters
    0x1c53bb6b: { holds: 'cues' },
    0x1f43b675: { holds: 'cluster' },
  },
  cues: { 0xbb: { holds: 'cue' } },
  cue: { 0xb3: { most: 8 }, 0xb7: { most: 64 } },
  cluster: { 0xe7: { most: 8 }, 0xa7: { most: 8 }, 0xab: { most: 8 }, 0x5854: { most: 64 }, 0xa3: 'frames', 0xa0: { holds: 'group' } },
  group: { 0xa1: 'frames', 0x9b: { most: 8 }, 0xfb: { most: 8 }, 0xfa: { most: 8 }, 0x75a2: { most: 8 } },
};

interface Seen {
  problems: string[];
  frames: number;
  segments: number;
}

interface Head {
  id: number;
  /** Null when the writer did not say. */
  size: number | null;
  length: number;
}

const width = (first: number): number => Math.clz32(first) - 23;

/** The id and size in front of an element, or null when there is none. */
function headAt(bytes: Buffer, at: number, to: number): Head | null {
  const idLength = width(bytes[at]!);
  if (idLength < 1 || idLength > 4 || at + idLength >= to) return null;
  const sizeLength = width(bytes[at + idLength]!);
  if (sizeLength < 1 || sizeLength > 8 || at + idLength + sizeLength > to) return null;
  let id = 0;
  for (let i = 0; i < idLength; i++) id = id * 256 + bytes[at + i]!;
  let size = bytes[at + idLength]! & (0xff >> sizeLength);
  let open = size === 0xff >> sizeLength;
  for (let i = 1; i < sizeLength; i++) {
    const byte = bytes[at + idLength + i]!;
    size = size * 256 + byte;
    open &&= byte === 0xff;
  }
  return { id, size: open ? null : size, length: idLength + sizeLength };
}

function framesOf(block: Buffer): number {
  const track = block.length > 0 ? width(block[0]!) : 0;
  const flags = block[track + 2];
  if (track < 1 || flags === undefined) return 0;
  return (flags & 0x06) === 0 ? 1 : (block[track + 3] ?? 0) + 1;
}

/**
 * Walks the elements of one parent and returns where it stopped: at `to`, or, inside an element of
 * unknown size, in front of the first id that belongs further out.
 */
function walk(bytes: Buffer, from: number, to: number, parent: string, open: boolean, seen: Seen): number {
  const times = new Map<number, number>();
  for (let at = from; at < to; ) {
    const head = headAt(bytes, at, to);
    const rule: Rule | undefined = head ? INSIDE[parent]![head.id] : undefined;
    const filler = head !== null && parent !== 'file' && (head.id === VOID || head.id === CRC);
    if (open && parent === 'cluster' && head && !rule && !filler && INSIDE.segment![head.id]) return at;
    const end = head ? (head.size === null ? to : at + head.length + head.size) : Infinity;
    const afterSegment = parent === 'file' && seen.segments > 0;
    if (!head || end > to || afterSegment) {
      const where = afterSegment || parent === 'file' ? 'after the segment or cut short' : 'inside the segment that are no element';
      seen.problems.push(`${to - at} bytes ${where}, at offset ${at}`);
      return to;
    }
    const body = bytes.subarray(at + head.length, end);
    let next = end;
    if (filler) {
      if (head.id === VOID && (body.length > SMALL || body.some((b) => b !== 0))) seen.problems.push(`void space at offset ${at} is not small and zero`);
      if (head.id === CRC && body.length > 4) seen.problems.push(`a checksum at offset ${at} holds more than it needs`);
    } else if (!rule) {
      seen.problems.push(`an unknown element at offset ${at}: ${end - at} bytes that are not looked at`);
    } else if (rule === 'frames') {
      seen.frames += framesOf(body);
    } else if ('holds' in rule) {
      const unsized = head.size === null;
      if (unsized && rule.holds !== 'segment' && rule.holds !== 'cluster') seen.problems.push(`an element without a size at offset ${at}`);
      next = walk(bytes, at + head.length, end, rule.holds, unsized, seen);
      if (rule.holds === 'segment') seen.segments++;
    } else {
      const count = (times.get(head.id) ?? 0) + 1;
      times.set(head.id, count);
      if (body.length > rule.most || count > (rule.times ?? Infinity)) seen.problems.push(`an element at offset ${at} holds more than it needs, or is there too often`);
    }
    if (head.size === null && !(rule && typeof rule === 'object' && 'holds' in rule)) {
      seen.problems.push(`an element without a size at offset ${at}`);
      return to;
    }
    at = next;
  }
  return to;
}

/** `packets` is how many the reader of the file found, or null when it read none. */
export function webmProblems(bytes: Uint8Array, packets: number | null): string[] {
  const whole = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seen: Seen = { problems: [], frames: 0, segments: 0 };
  walk(whole, 0, whole.length, 'file', false, seen);
  if (packets !== null && seen.frames !== packets) seen.problems.push(`${seen.frames} frames stored in blocks, ${packets} packets read`);
  return seen.problems;
}
