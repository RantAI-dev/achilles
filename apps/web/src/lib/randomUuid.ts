// RFC 4122 v4 UUIDs without requiring a secure context: over plain HTTP on a
// LAN IP `crypto.randomUUID` is undefined while `getRandomValues` still works.
export interface RandomSource {
  randomUUID?: () => string;
  getRandomValues?: (array: Uint8Array) => Uint8Array;
}

function format(bytes: Uint8Array): string {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function randomUuid(source: RandomSource = (globalThis.crypto as RandomSource | undefined) ?? {}): string {
  if (typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  if (typeof source.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    source.getRandomValues(bytes);
    return format(bytes);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return format(bytes);
}
