/** Looks for the forbidden strings in bytes, in every form they could be written in. */

export interface Needle {
  /** Line of the list, counted from 1. The string itself is never written out. */
  line: number;
  form: string;
  bytes: Buffer;
}

export interface TextHit {
  line: number;
  form: string;
  offset: number;
}

/** ASCII letters in lower case; applied to both sides, so upper case in an id or name hides nothing. */
function fold(bytes: Uint8Array): Buffer {
  const out = Buffer.from(bytes);
  for (let i = 0; i < out.length; i++) if (out[i]! >= 0x41 && out[i]! <= 0x5a) out[i]! += 32;
  return out;
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

export function needles(strings: string[]): Needle[] {
  return strings.flatMap((s, i) => {
    const json = JSON.stringify(s).slice(1, -1);
    const escaped = json.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const forms: [string, Buffer][] = [
      ['UTF-8', Buffer.from(s, 'utf8')],
      ['UTF-16LE', Buffer.from(s, 'utf16le')],
      ['UTF-16BE', Buffer.from(s, 'utf16le').swap16()],
      ['JSON', Buffer.from(json, 'utf8')],
      ['JSON ASCII', Buffer.from(escaped, 'utf8')],
    ];
    if (UUID.test(s)) forms.push(['UUID bytes', Buffer.from(s.replaceAll('-', ''), 'hex')]);
    const seen = new Set<string>();
    return forms.flatMap(([form, raw]) => {
      const bytes = fold(raw);
      const key = bytes.toString('hex');
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ line: i + 1, form, bytes }];
    });
  });
}

/** The first place of each string and form. */
export function searchText(haystack: Uint8Array, list: Needle[]): TextHit[] {
  const folded = fold(haystack);
  return list.flatMap(({ line, form, bytes }) => {
    const offset = folded.indexOf(bytes);
    return offset < 0 ? [] : [{ line, form, offset }];
  });
}
