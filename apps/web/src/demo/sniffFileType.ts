import { detectMediaType, isGifBytes } from '../lib/mediaSniff';

function asciiAt(bytes: Uint8Array, at: number, length: number): string {
  return bytes.length >= at + length ? String.fromCharCode(...bytes.subarray(at, at + length)) : '';
}

/** crates/achilles-blobs/src/sniff.rs is_mpeg_audio: an ID3 tag or a valid MPEG frame sync. */
function isMpegAudio(bytes: Uint8Array): boolean {
  if (asciiAt(bytes, 0, 3) === 'ID3') return true;
  if (bytes.length < 3) return false;
  const layer = (bytes[1] >> 1) & 0x03;
  return (
    bytes[0] === 0xff &&
    bytes[1] !== 0xd8 &&
    (bytes[1] & 0xe0) === 0xe0 &&
    ((bytes[1] >> 3) & 0x03) !== 0b01 &&
    (layer === 0b01 || layer === 0b10) &&
    (bytes[2] >> 4) !== 0x0f &&
    ((bytes[2] >> 2) & 0x03) !== 0b11
  );
}

/**
 * The type sniffed from a file's first bytes: `detectMediaType` plus the `detect_file` extras it
 * misses (GIF, PDF, and the audio types), in the server's order.
 */
export function sniffFileType(bytes: Uint8Array): string | null {
  const sniffed = detectMediaType(bytes);
  if (sniffed) return sniffed;
  // sniff.rs detect_file: an ftyp box the five-type sniff rejects never falls through,
  // except the audio brand `M4A `.
  if (asciiAt(bytes, 4, 4) === 'ftyp') {
    return asciiAt(bytes, 8, 4) === 'M4A ' ? 'audio/mp4' : null;
  }
  // crates/achilles-blobs/src/sniff.rs:73-75 detect_file names a PDF the five-type sniff misses.
  const pdf =
    bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  if (pdf) return 'application/pdf';
  if (isGifBytes(bytes)) return 'image/gif';
  // sniff.rs detect_file audio: OggS, RIFF/WAVE, then MPEG audio.
  if (asciiAt(bytes, 0, 4) === 'OggS') return 'audio/ogg';
  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WAVE') return 'audio/wav';
  if (isMpegAudio(bytes)) return 'audio/mpeg';
  return null;
}
