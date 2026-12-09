// The Rust copy (crates/achilles-blobs/src/sniff.rs) returns None as soon as bytes 4..8 are "ftyp"
// and the brand is not allowed, without falling through to the WebM check. These cases pin that order.
import { describe, expect, it } from 'bun:test';
import { detectMediaType } from '../mediaSniff';

function ascii(text: string): number[] {
  return Array.from(text, (ch) => ch.charCodeAt(0));
}

describe('detectMediaType ftyp order', () => {
  it('returns null when ftyp with a disallowed brand also carries the WebM doctype', () => {
    const bytes = new Uint8Array(64);
    bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0);
    bytes.set(ascii('ftyp'), 4);
    bytes.set(ascii('webm'), 8);
    expect(detectMediaType(bytes)).toBeNull();
  });

  it('still recognises an allowed MP4 brand', () => {
    const bytes = new Uint8Array(64);
    bytes.set([0x00, 0x00, 0x00, 0x18], 0);
    bytes.set(ascii('ftyp'), 4);
    bytes.set(ascii('isom'), 8);
    expect(detectMediaType(bytes)).toBe('video/mp4');
  });
});
