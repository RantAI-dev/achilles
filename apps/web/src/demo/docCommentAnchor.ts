// The server's anchor check (crates/achilles-docs/src/comments/anchor.rs) read by hand, so the demo
// needs no `yjs`: tag 0 (an item), the client id, the clock, the assoc, and nothing after it.

const MAX_ANCHOR_BYTES = 128;
const PADDED_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// `yrs` client ids are below 2^53.
const CLIENT_ID_LIMIT = 1n << 53n;
// The most bytes of one varint the server reads.
const MAX_VARINT_BYTES = 11;

function decodeBase64(raw: string): Uint8Array | null {
  if (!PADDED_BASE64_RE.test(raw)) return null;
  const binary = atob(raw);
  // A spelling with stray low bits decodes but is not the canonical one.
  return btoa(binary) === raw ? Uint8Array.from(binary, (c) => c.charCodeAt(0)) : null;
}

/** The magnitude of one varint from `at`; a signed one gives its first byte's sign bit up. */
function readVarint(bytes: Uint8Array, at: number, signed: boolean): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  for (let i = at; i < bytes.length && i - at < MAX_VARINT_BYTES; i += 1) {
    const bits = signed && i === at ? 6n : 7n;
    value |= (BigInt(bytes[i]) & ((1n << bits) - 1n)) << shift;
    shift += bits;
    if (bytes[i] < 0x80) return { value, next: i + 1 };
  }
  return null;
}

/** Whether `raw` is padded base64 of one Yjs relative position that names an item. */
export function isItemAnchor(raw: string): boolean {
  const bytes = decodeBase64(raw);
  if (bytes === null || bytes.length === 0 || bytes.length > MAX_ANCHOR_BYTES) return false;
  const tag = readVarint(bytes, 0, false);
  if (tag === null || tag.value !== 0n) return false;
  const client = readVarint(bytes, tag.next, false);
  if (client === null || client.value >= CLIENT_ID_LIMIT) return false;
  const clock = readVarint(bytes, client.next, false);
  if (clock === null) return false;
  const assoc = readVarint(bytes, clock.next, true);
  if (assoc === null || assoc.next !== bytes.length) return false;
  const negative = (bytes[clock.next] & 0x40) !== 0;
  return assoc.value <= (negative ? 128n : 127n);
}
