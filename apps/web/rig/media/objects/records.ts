/** The JSON records of a log, read strictly: exact fields, exact types, no repeated key (rule 8). */

export type Kind = 'audio' | 'video';

export interface Person {
  id: string;
  conn: string;
  name: string;
}

export interface Track {
  n: number;
  person: string;
  kind: Kind;
  source: string;
  muted: boolean;
}

export interface State {
  us: number;
  clock: { offsetUs: number; errUs: number };
  connected: boolean;
  people: Person[];
  tracks: Track[];
  speakers: string[];
}

export type Event = { us: number } & (
  | { e: 'connected' | 'disconnected' }
  | ({ e: 'join' } & Person)
  | { e: 'leave'; id: string }
  | ({ e: 'track' } & Track)
  | { e: 'untrack' | 'mute' | 'unmute'; n: number }
  | { e: 'speakers'; speakers: string[] }
);

const MAX_JSON = 1024 * 1024;
const SOURCES: Record<Kind, string[]> = { audio: ['microphone', 'screen_share_audio'], video: ['camera', 'screen_share'] };

type Check = (value: unknown) => boolean;
type Shape = Record<string, Check>;

const int: Check = (v) => Number.isSafeInteger(v);
const text: Check = (v) => typeof v === 'string';
const flag: Check = (v) => typeof v === 'boolean';
const trackNo: Check = (v) => int(v) && (v as number) >= 1 && (v as number) <= 65535;
const list = (of: Check): Check => (v) => Array.isArray(v) && v.every(of);
const object = (shape: Shape): Check => (v) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === Object.keys(shape).length && keys.every((key) => Object.hasOwn(shape, key) && shape[key]!((v as Record<string, unknown>)[key]));
};

const PERSON: Shape = { id: text, conn: text, name: text };
const TRACK: Shape = { n: trackNo, person: text, kind: text, source: text, muted: flag };
const known = (t: { kind: string; source: string }): boolean => Object.hasOwn(SOURCES, t.kind) && SOURCES[t.kind as Kind].includes(t.source);
const track: Check = (v) => object(TRACK)(v) && known(v as Track);

const STATE: Shape = {
  us: int,
  clock: object({ offsetUs: int, errUs: (v) => int(v) && (v as number) >= 0 }),
  connected: flag,
  people: list(object(PERSON)),
  tracks: list(track),
  speakers: list(text),
};

const EVENTS: Record<string, Shape> = {
  connected: {},
  disconnected: {},
  join: PERSON,
  leave: { id: text },
  track: TRACK,
  untrack: { n: trackNo },
  mute: { n: trackNo },
  unmute: { n: trackNo },
  speakers: { speakers: list(text) },
};

/** Whether an object of well formed JSON names a key twice; `JSON.parse` keeps the last one silently. */
function repeatsKey(json: string): boolean {
  const open: (Set<string> | null)[] = [];
  const string = /"(?:[^"\\]|\\.)*"/y;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '{') open.push(new Set());
    else if (c === '[') open.push(null);
    else if (c === '}' || c === ']') open.pop();
    else if (c === '"') {
      string.lastIndex = i;
      const token = string.exec(json)![0];
      i += token.length - 1;
      let next = i + 1;
      while (' \t\n\r'.includes(json[next] ?? 'x')) next++;
      const keys = open[open.length - 1];
      if (json[next] !== ':' || !keys) continue;
      const key = JSON.parse(token) as string;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** The value and its text, or the reason it is refused. */
function read(payload: Uint8Array): { value: unknown; json: string } | string {
  if (payload.length > MAX_JSON) return 'JSON longer than 1 MiB';
  let json: string;
  let value: unknown;
  try {
    json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload);
    value = JSON.parse(json);
  } catch {
    return 'not valid UTF-8 JSON';
  }
  return repeatsKey(json) ? 'a key is repeated' : { value, json };
}

export function readState(payload: Uint8Array): { record: State } | { why: string } {
  const got = read(payload);
  if (typeof got === 'string') return { why: got };
  if (!object(STATE)(got.value)) return { why: 'state record with a missing, unknown or wrong field' };
  return { record: got.value as State };
}

export function readEvent(payload: Uint8Array): { record: Event } | { why: string } {
  const got = read(payload);
  if (typeof got === 'string') return { why: got };
  const e = (got.value as { e?: unknown } | null)?.e;
  if (typeof e !== 'string' || !Object.hasOwn(EVENTS, e)) return { why: 'unknown event' };
  if (!object({ us: int, e: text, ...EVENTS[e] })(got.value) || (e === 'track' && !known(got.value as Track))) {
    return { why: `${e} event with a missing, unknown or wrong field` };
  }
  return { record: got.value as Event };
}
