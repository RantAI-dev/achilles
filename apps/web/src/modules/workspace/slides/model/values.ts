// Plain values as a reader takes them (rule R1): each check gives the value, or `null` for absent.
// A value is never walked further than the schema is deep.

/** A plain object, and nothing else: not a buffer, not a list, not an object with a prototype of its own. */
export function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object') return null;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null ? (value as Record<string, unknown>) : null;
}

/** A plain object with no key but these. A value with one more is not this value. */
export function only(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const map = record(value);
  return map && Object.keys(map).every((key) => keys.includes(key)) ? map : null;
}

/** Plain data of the same shape and values. Anything else, a Yjs type too, is alike only to itself. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!(Array.isArray(a) && Array.isArray(b)) && !(record(a) && record(b))) return false;
  const [one, other] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(one);
  return keys.length === Object.keys(other).length && keys.every((key) => same(one[key], other[key]));
}

export function own(map: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** A whole number from `min` to `max`. */
export function whole(value: unknown, min: number, max: number): number | null {
  // `+ 0` turns -0 into 0, so two readers give the same.
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value + 0 : null;
}

export function oneOf<T extends string>(value: unknown, words: readonly T[]): T | null {
  return typeof value === 'string' && (words as readonly string[]).includes(value) ? (value as T) : null;
}

/** A list of `min` to `max` items. */
export function list(value: unknown, min: number, max: number): readonly unknown[] | null {
  return Array.isArray(value) && value.length >= min && value.length <= max ? value : null;
}

const ID = /^[A-Za-z0-9_-]{1,16}$/;
const POSITION = /^[0-9A-Za-z]{0,255}[1-9A-Za-z]$/;
const CONTROL = /\p{Cc}/u;
const CONTROL_BUT_NEWLINE = /(?!\n)\p{Cc}/u;

export const isId = (value: string): boolean => ID.test(value);
export const id = (value: unknown): string | null => (typeof value === 'string' && ID.test(value) ? value : null);
export const position = (value: unknown): string | null => (typeof value === 'string' && POSITION.test(value) ? value : null);

/** 1 to `max` UTF-16 units without control characters. */
export function printable(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value) ? value : null;
}

export const name = (value: unknown): string | null => printable(value, 255);
export const font = (value: unknown): string | null => printable(value, 64);

/** The alternative text, which may have more than one line. */
export function alt(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !CONTROL_BUT_NEWLINE.test(value) ? value : null;
}

const MAX_URL_BYTES = 2048;

/** The URL rule of Docs, the same steps as the document codec's. */
export function hrefAllowed(raw: string): boolean {
  if (raw.length > MAX_URL_BYTES || new TextEncoder().encode(raw).length > MAX_URL_BYTES) return false;
  // eslint-disable-next-line no-control-regex -- the C0 controls are what the rule trims and refuses
  const cleaned = raw.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '');
  // eslint-disable-next-line no-control-regex -- as above
  if (cleaned === '' || /[\u0000-\u001f\u007f]/.test(cleaned)) return false;
  if (cleaned.startsWith('#')) return true;
  if (cleaned.startsWith('/')) return cleaned[1] !== '/' && cleaned[1] !== '\\';
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):(.+)$/s.exec(cleaned);
  if (!scheme) return false;
  const lower = scheme[1].toLowerCase();
  if (lower === 'mailto' || lower === 'tel') return true;
  return (lower === 'http' || lower === 'https') && /^\/\/[^/\\]/.test(scheme[2]);
}
