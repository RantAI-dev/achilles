/** Looks for the forbidden strings in bytes, in every form `forms.ts` knows. */
import { foldBytes, foldText, isShort, needles, type Needle } from './forms';

export { needles, type Needle };

/** What to look for: the long strings in all bytes, the short ones only as a word of a name or field. */
export interface Sought {
  needles: Needle[];
  words: { line: number; word: RegExp }[];
}

export function sought(strings: string[]): Sought {
  const words = strings.flatMap((string, i) => {
    if (!isShort(string)) return [];
    const letters = foldText(string).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    return [{ line: i + 1, word: new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${letters}(?![\\p{L}\\p{N}\\p{M}])`, 'u') }];
  });
  return { needles: needles(strings), words };
}

/** Lines of the short strings that stand in the text with no letter or digit next to them. */
export function searchWords(text: string, { words }: Sought): number[] {
  const folded = foldText(text);
  return words.filter(({ word }) => word.test(folded)).map(({ line }) => line);
}

/** The name as it is written and as a percent encoded name reads. */
export function readingsOfName(name: string): string[] {
  try {
    return [name, decodeURIComponent(name)];
  } catch {
    return [name];
  }
}

/** Every text value inside a JSON record. */
export function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsIn) : [];
}

export interface TextHit {
  line: number;
  form: string;
  /** Of the string itself, or of the piece it was read in when only its letters matched. */
  offset: number;
}

const PIECE = 1 << 20;
/** More than the longest string takes in any reading. */
const OVERLAP = 8192;

/** The bytes as text in every way it may have been written, at both places a pair of bytes can start. */
function readings(piece: Buffer): (() => string)[] {
  const pairs = (from: number): Buffer => piece.subarray(from, from + ((piece.length - from) & ~1));
  return [
    () => piece.toString('utf8'),
    ...[0, 1].flatMap((from) => [() => pairs(from).toString('utf16le'), () => Buffer.from(pairs(from)).swap16().toString('utf16le')]),
  ];
}

/** The first place of each string and form. */
export function searchText(haystack: Uint8Array, list: Needle[]): TextHit[] {
  const whole = Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength);
  const folded = foldBytes(whole);
  const hits = new Map<string, TextHit>();
  const add = (line: number, form: string, offset: number): void => {
    if (!hits.has(`${line} ${form}`)) hits.set(`${line} ${form}`, { line, form, offset });
  };
  const texts: { line: number; form: string; text: string }[] = [];
  for (const needle of list) {
    if ('text' in needle) texts.push(needle);
    else {
      const offset = (needle.exact ? whole : folded).indexOf(needle.bytes);
      if (offset >= 0) add(needle.line, needle.form, offset);
    }
  }
  // Only the strings that no bytes gave away need the slower reading as text.
  const found = new Set([...hits.values()].map((hit) => hit.line));
  let open = texts.filter((t) => !found.has(t.line));
  for (let at = 0; at < whole.length && open.length > 0; at += PIECE) {
    for (const read of readings(whole.subarray(at, at + PIECE + OVERLAP))) {
      const text = foldText(read());
      for (const t of open) if (text.includes(t.text)) add(t.line, t.form, at);
      const now = new Set([...hits.values()].map((hit) => hit.line));
      open = open.filter((t) => !now.has(t.line));
      if (open.length === 0) break;
    }
  }
  return [...hits.values()].sort((a, b) => a.line - b.line);
}
