/**
 * What a forbidden string can look like once somebody wrote it: other letter cases and normal forms,
 * cut like a long name, as an id's bytes, and encoded as hex, base64 or percent signs.
 */

interface Named {
  /** Line of the list, counted from 1. The string itself is never written out. */
  line: number;
  form: string;
}

/** `exact` bytes keep their case, because in base64 the case carries the value. */
export type Needle = Named & ({ bytes: Buffer; exact: boolean } | { text: string });

/** The writer of the log cuts a name at this many bytes. */
const NAME_BYTES = 256;
/** Fewer base64 characters than this match by chance all the time. */
const MIN_BASE64 = 4;
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** ASCII letters in lower case; applied to both sides, so upper case in an id or name hides nothing. */
export function foldBytes(bytes: Uint8Array): Buffer {
  const out = Buffer.from(bytes);
  for (let i = 0; i < out.length; i++) if (out[i]! >= 0x41 && out[i]! <= 0x5a) out[i]! += 32;
  return out;
}

/** Full case folding over the decomposed form, so that no way of writing a letter hides it. */
export function foldText(text: string): string {
  return text.normalize('NFD').toUpperCase().toLowerCase().replaceAll('ß', 'ss').replaceAll('ς', 'σ').normalize('NFD');
}

function cut(text: string): string {
  let out = '';
  let size = 0;
  for (const letter of text) {
    size += Buffer.byteLength(letter);
    if (size > NAME_BYTES) break;
    out += letter;
  }
  return out;
}

function variants(string: string): string[] {
  const normal = [string, string.normalize('NFC'), string.normalize('NFD')];
  if (UUID.test(string)) normal.push(string.replaceAll('-', ''));
  const cased = normal.flatMap((v) => [v, v.toLowerCase(), v.toUpperCase()]);
  return [...new Set(cased.flatMap((v) => [v, cut(v)]))];
}

/** The characters of base64 that the data alone decides, for each of the three places it can start at. */
function base64Cores(data: Buffer): string[] {
  return [0, 1, 2].flatMap((lead) => {
    const whole = Buffer.concat([Buffer.alloc(lead), data]).toString('base64');
    const core = whole.slice(Math.ceil((lead * 4) / 3), Math.floor(((lead + data.length) * 4) / 3));
    return core.length >= MIN_BASE64 ? [core] : [];
  });
}

type Form = [form: string, bytes: Buffer, exact?: boolean];

const everyByte = (data: Buffer): Buffer => Buffer.from([...data].map((b) => `%${b.toString(16).padStart(2, '0')}`).join(''));

function encoded(data: Buffer, what: string): Form[] {
  return [
    [`hex of ${what}`, Buffer.from(data.toString('hex'))],
    [`percent signs for ${what}`, everyByte(data)],
    ...base64Cores(data).flatMap((core): Form[] => [
      [`base64 of ${what}`, Buffer.from(core), true],
      [`base64url of ${what}`, Buffer.from(core.replaceAll('+', '-').replaceAll('/', '_')), true],
    ]),
  ];
}

function textForms(v: string): Form[] {
  const utf8 = Buffer.from(v, 'utf8');
  const wide = Buffer.from(v, 'utf16le');
  const json = JSON.stringify(v).slice(1, -1);
  const escaped = json.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const percent = encodeURIComponent(utf8.toString());
  return [
    ['UTF-8', utf8],
    ['UTF-16LE', wide],
    ['UTF-16BE', Buffer.from(wide).swap16()],
    ['JSON', Buffer.from(json)],
    ['JSON ASCII', Buffer.from(escaped)],
    ['percent encoding', Buffer.from(percent)],
    ['plus encoding', Buffer.from(percent.replaceAll('%20', '+'))],
    ['form encoding', Buffer.from(new URLSearchParams({ v }).toString().slice(2))],
    ...encoded(utf8, 'the text'),
    ...base64Cores(wide).map((core): Form => ['base64 of UTF-16', Buffer.from(core), true]),
  ];
}

/** An id as its 16 bytes, in the order of the standard and in the mixed one of Microsoft. */
function idForms(id: string): Form[] {
  const raw = Buffer.from(id.replaceAll('-', ''), 'hex');
  const turned = (from: number, to: number): Buffer => Buffer.from(raw.subarray(from, to)).reverse();
  const mixed = Buffer.concat([turned(0, 4), turned(4, 6), turned(6, 8), raw.subarray(8)]);
  return [
    ['UUID bytes', raw],
    ...encoded(raw, 'UUID bytes'),
    ['mixed-endian UUID bytes', mixed],
    ...encoded(mixed, 'mixed-endian UUID bytes'),
  ];
}

/** A string of fewer letters stands somewhere in any larger run of media bytes by chance. */
const LETTERS = 4;

export const isShort = (string: string): boolean => [...string.normalize('NFC')].length < LETTERS;

/** The strings that are long enough to be sought in any bytes. */
export function needles(strings: string[]): Needle[] {
  return strings.flatMap((string, i) => {
    if (isShort(string)) return [];
    const line = i + 1;
    const all = variants(string);
    const forms = [...all.flatMap(textForms), ...(UUID.test(string) ? idForms(string) : [])];
    const seen = new Set<string>();
    const out: Needle[] = [];
    for (const [form, written, exact = false] of forms) {
      const bytes = exact ? written : foldBytes(written);
      const key = `${exact} ${bytes.toString('hex')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ line, form, bytes, exact });
    }
    for (const text of new Set(all.map(foldText))) out.push({ line, form: 'another case or normal form', text });
    return out;
  });
}
