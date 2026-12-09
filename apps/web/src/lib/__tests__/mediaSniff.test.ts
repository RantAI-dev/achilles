// Media types recognised from an object's first bytes, over the fixture shared with Rust
// (`crates/achilles-blobs/tests/sniff_fixture.rs`). The demo transport uses this to accept room media
// the way the server does. Written by the lead before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { detectMediaType, SNIFF_PREFIX_BYTES } from '../mediaSniff';
import fixture from './fixtures/media-sniff-cases.json';

interface SniffCase {
  name: string;
  prefixHex: string;
  expect: string | null;
}

function bytesOf(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const cases = (fixture as { cases: SniffCase[] }).cases;

describe('detectMediaType', () => {
  it('has the cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  for (const c of cases) {
    it(c.name, () => {
      expect(detectMediaType(bytesOf(c.prefixHex))).toBe(c.expect);
    });
  }

  it('reads only the first 64 bytes', () => {
    expect(SNIFF_PREFIX_BYTES).toBe(64);
    const png = new Uint8Array(200);
    png.set(bytesOf('89504e470d0a1a0a0000000d49484452'));
    expect(detectMediaType(png)).toBe('image/png');
    const ebml = new Uint8Array(68);
    ebml.set(bytesOf('1a45dfa3'));
    ebml.set(new TextEncoder().encode('webm'), 64);
    expect(detectMediaType(ebml)).toBeNull();
  });
});
