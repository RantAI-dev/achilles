// The values the server takes for every attribute of every node and mark. Written by hand; the
// parity test compares it with crates/achilles-doc-codec/doc-schema.v1.json.

export interface AttrRule {
  type: 'int' | 'string' | 'bool' | 'intArray';
  nullable: boolean;
  default: unknown;
  enum?: readonly (string | number)[];
  min?: number;
  max?: number;
  maxLen?: number;
  format?: 'uuid' | 'lang' | 'url' | 'blobSrc';
  allowZero?: boolean;
  lengthEqualsAttr?: string;
  /** The two below are the server's; nothing here reads them. */
  serverForce?: string;
  localMaxFloat?: number;
}

const image = { type: 'int', default: null, nullable: true, min: 1, max: 10000, localMaxFloat: 100000 } as const;

const cell: Record<string, AttrRule> = {
  colspan: { type: 'int', default: 1, nullable: false, min: 1, max: 50 },
  rowspan: { type: 'int', default: 1, nullable: false, min: 1, max: 500 },
  colwidth: {
    type: 'intArray',
    default: null,
    nullable: true,
    allowZero: true,
    min: 10,
    max: 4000,
    localMaxFloat: 100000,
    lengthEqualsAttr: 'colspan',
  },
  align: { type: 'string', default: null, nullable: true, enum: ['left', 'center', 'right'] },
};

const REL = 'noopener noreferrer nofollow';

export const ATTRIBUTE_RULES: Readonly<Record<string, Record<string, AttrRule>>> = {
  heading: { level: { type: 'int', default: 1, nullable: false, enum: [1, 2, 3, 4, 5, 6] } },
  orderedList: {
    start: { type: 'int', default: 1, nullable: false, min: 1, max: 1_000_000 },
    type: { type: 'string', default: null, nullable: true, enum: ['1', 'a', 'A', 'i', 'I'] },
  },
  taskItem: {
    checked: { type: 'bool', default: false, nullable: false },
    id: { type: 'string', default: null, nullable: true, format: 'uuid', maxLen: 36 },
  },
  codeBlock: { language: { type: 'string', default: null, nullable: true, format: 'lang', maxLen: 32 } },
  tableHeader: cell,
  tableCell: cell,
  mention: {
    id: { type: 'string', default: null, nullable: false, format: 'uuid', maxLen: 36 },
    label: { type: 'string', default: null, nullable: true, maxLen: 256 },
    mentionSuggestionChar: { type: 'string', default: '@', nullable: false, enum: ['@'] },
  },
  image: {
    src: { type: 'string', default: null, nullable: false, format: 'blobSrc', maxLen: 64 },
    alt: { type: 'string', default: null, nullable: true, maxLen: 1024 },
    title: { type: 'string', default: null, nullable: true, maxLen: 1024 },
    width: image,
    height: image,
  },
  link: {
    href: { type: 'string', default: null, nullable: false, format: 'url', maxLen: 2048 },
    target: { type: 'string', default: '_blank', nullable: true, enum: ['_blank'] },
    rel: { type: 'string', default: REL, nullable: true, enum: [REL], serverForce: REL },
    class: { type: 'string', default: null, nullable: true, enum: [] },
    title: { type: 'string', default: null, nullable: true, maxLen: 1024 },
  },
};

export const URL_RULES = {
  schemes: ['http', 'https', 'mailto', 'tel'],
  allowRelativeSlash: true,
  disallowProtocolRelative: true,
  disallowBackslashAfterSlash: true,
  allowFragment: true,
  maxBytes: 2048,
} as const;

export const BLOB_PREFIX = '/v1/blobs/';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,32}$/;

const byteLength = (value: string) => new TextEncoder().encode(value).length;

/** The server's steps (`validate_url` in the codec), in its order. */
export function isAllowedUrl(raw: string): boolean {
  if (byteLength(raw) > URL_RULES.maxBytes) return false;
  // eslint-disable-next-line no-control-regex -- control characters are what this strips
  const url = raw.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '');
  // eslint-disable-next-line no-control-regex -- and what it then refuses
  if (!url || /[\u0000-\u001f\u007f]/.test(url)) return false;
  if (url.startsWith('#')) return URL_RULES.allowFragment;
  if (url.startsWith('/')) return url[1] !== '/' && url[1] !== '\\';
  const [, scheme, rest] = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(url) ?? [];
  if (!rest) return false;
  const lower = scheme.toLowerCase();
  if (!(URL_RULES.schemes as readonly string[]).includes(lower)) return false;
  return lower === 'http' || lower === 'https' ? /^\/\/[^/\\]/.test(rest) : true;
}

/** A domain or an email address without a scheme, as autolink reads it from the text. */
export function isBareAddress(value: string): boolean {
  return /^(?:[^\s/?#:\\@]+@)?[^\s/?#:\\@]+\.[^\s/?#:\\@.]{2,}(?::\d+)?(?:[/?#]|$)/.test(value);
}

function matches(value: string, format: AttrRule['format']): boolean {
  if (format === 'uuid') return UUID.test(value);
  if (format === 'lang') return LANGUAGE.test(value);
  if (format === 'url') return isAllowedUrl(value);
  if (format === 'blobSrc') return value.startsWith(BLOB_PREFIX) && UUID.test(value.slice(BLOB_PREFIX.length));
  return true;
}

/** The longest start of `value` that is at most `max` bytes of UTF-8. */
function truncated(value: string, max: number): string {
  let out = '';
  let bytes = 0;
  for (const char of value) {
    bytes += byteLength(char);
    if (bytes > max) break;
    out += char;
  }
  return out;
}

const DROP = Symbol('drop');

/** What a value that cannot be kept becomes: null, else the default, else its owner goes. */
function fallback(rule: AttrRule): unknown {
  if (rule.nullable) return rule.default ?? null;
  return rule.default ?? DROP;
}

function cleanInt(name: string, rule: AttrRule, value: unknown): unknown {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback(rule);
  const int = Math.round(value);
  const low = rule.min ?? (rule.enum?.[0] as number | undefined) ?? int;
  const high = rule.max ?? (rule.enum?.[rule.enum.length - 1] as number | undefined) ?? int;
  if (int >= low && int <= high) return int;
  // A list that starts at a wrong number starts at one; a level or a span takes the nearest.
  if (name === 'start') return rule.default;
  return Math.min(Math.max(int, low), high);
}

function cleanString(rule: AttrRule, value: unknown): unknown {
  if (typeof value !== 'string') return fallback(rule);
  if (rule.enum && !rule.enum.includes(value)) return fallback(rule);
  if (rule.format) {
    const tooLong = rule.maxLen !== undefined && byteLength(value) > rule.maxLen;
    return !tooLong && matches(value, rule.format) ? value : fallback(rule);
  }
  return rule.maxLen !== undefined && byteLength(value) > rule.maxLen ? truncated(value, rule.maxLen) : value;
}

/** A column width with a null entry, a wrong length or a value out of range is no width at all. */
function cleanWidths(rule: AttrRule, value: unknown, length: unknown): unknown {
  if (!Array.isArray(value) || value.length !== length) return null;
  const fits = (width: unknown) =>
    typeof width === 'number' &&
    Number.isInteger(width) &&
    ((rule.allowZero === true && width === 0) || (width >= (rule.min ?? 0) && width <= (rule.max ?? width)));
  return value.every(fits) ? value : null;
}

/**
 * The attributes of a node or mark of `type` with only allowed values, `attrs` itself when they all
 * are, and null when the node or mark has to go.
 */
export function cleanAttrs(type: string, attrs: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const rules = ATTRIBUTE_RULES[type];
  if (!rules) return attrs;
  const out: Record<string, unknown> = { ...attrs };
  let changed = false;
  for (const [name, rule] of Object.entries(rules)) {
    const value = attrs[name] ?? null;
    let next: unknown;
    if (value === null) next = rule.nullable ? null : fallback(rule);
    else if (rule.type === 'int') next = cleanInt(name, rule, value);
    else if (rule.type === 'string') next = cleanString(rule, value);
    else if (rule.type === 'bool') next = typeof value === 'boolean' ? value : fallback(rule);
    else next = cleanWidths(rule, value, out[rule.lengthEqualsAttr ?? '']);
    if (next === DROP) return null;
    if (next !== value) {
      out[name] = next;
      changed = true;
    }
  }
  return changed ? out : attrs;
}
