// The server's anchor check (crates/achilles-docs/src/comments/anchor.rs), so the demo needs no
// `yjs`: the byte 0 (an item), the client id, the clock, the assoc, and nothing after it.

const MAX_ANCHOR_BYTES = 128;
const PADDED_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// Client ids are below 2^53 and clocks are u32.
const CLIENT_ID_LIMIT = 1n << 53n;
const CLOCK_LIMIT = 1n << 32n;
// The longest spelling of a client id, and of a clock.
const MAX_CLIENT_BYTES = 8;
const MAX_CLOCK_BYTES = 5;

function decodeBase64(raw: string): Uint8Array | null {
  if (!PADDED_BASE64_RE.test(raw)) return null;
  const binary = atob(raw);
  // A spelling with stray low bits decodes but is not the canonical one.
  return btoa(binary) === raw ? Uint8Array.from(binary, (c) => c.charCodeAt(0)) : null;
}

/** One unsigned varint of at most `maxBytes` from `at`. */
function readUint(bytes: Uint8Array, at: number, maxBytes: number): { value: bigint; next: number } | null {
  let value = 0n;
  for (let i = at; i < bytes.length && i - at < maxBytes; i += 1) {
    value |= BigInt(bytes[i] & 0x7f) << BigInt(7 * (i - at));
    if (bytes[i] < 0x80) return { value, next: i + 1 };
  }
  return null;
}

/** Whether `bytes` is exactly one signed varint in the i8 range, in at most two bytes. */
function isAssoc(bytes: Uint8Array): boolean {
  const [first, last] = bytes;
  const one = bytes.length === 1 && first < 0x80;
  const two = bytes.length === 2 && first >= 0x80 && last < 0x80;
  if (!one && !two) return false;
  const magnitude = (first & 0x3f) | (two ? last << 6 : 0);
  return magnitude <= ((first & 0x40) === 0 ? 127 : 128);
}

/** Whether `raw` is padded base64 of one Yjs relative position that names an item. */
export function isItemAnchor(raw: string): boolean {
  const bytes = decodeBase64(raw);
  if (bytes === null || bytes.length > MAX_ANCHOR_BYTES || bytes[0] !== 0) return false;
  const client = readUint(bytes, 1, MAX_CLIENT_BYTES);
  if (client === null || client.value >= CLIENT_ID_LIMIT) return false;
  const clock = readUint(bytes, client.next, MAX_CLOCK_BYTES);
  if (clock === null || clock.value >= CLOCK_LIMIT) return false;
  return isAssoc(bytes.subarray(clock.next));
}
