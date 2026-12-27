/** The two small containers ffmpeg reads the frames of a log from: IVF for VP8, Ogg for Opus. */

/** Time base of the IVF writer; the time stamp of a frame is its number. */
const IVF_RATE = 30;

export function ivf(frames: Uint8Array[], width: number, height: number): Uint8Array {
  const head = Buffer.alloc(32);
  head.write('DKIF', 0);
  head.writeUInt16LE(32, 6);
  head.write('VP80', 8);
  head.writeUInt16LE(width, 12);
  head.writeUInt16LE(height, 14);
  head.writeUInt32LE(IVF_RATE, 16);
  head.writeUInt32LE(1, 20);
  head.writeUInt32LE(frames.length, 24);
  const parts: Uint8Array[] = [head];
  frames.forEach((frame, i) => {
    const at = Buffer.alloc(12);
    at.writeUInt32LE(frame.length, 0);
    at.writeBigUInt64LE(BigInt(i), 4);
    parts.push(at, frame);
  });
  return Buffer.concat(parts);
}

/** Samples at 48 kHz an Opus packet decodes to (RFC 6716, section 3), or 0 when its head is wrong. */
export function opusSamples(packet: Uint8Array): number {
  const toc = packet[0];
  if (toc === undefined) return 0;
  const config = toc >> 3;
  const size = config < 12 ? [480, 960, 1920, 2880][config % 4]! : config < 16 ? [480, 960][config % 2]! : [120, 240, 480, 960][config % 4]!;
  const count = (toc & 3) === 0 ? 1 : (toc & 3) === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return count * size > 5760 ? 0 : count * size;
}

const CRC = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i << 24;
  for (let bit = 0; bit < 8; bit++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
  return c >>> 0;
});

function page(packet: Uint8Array, type: number, granule: number, number: number): Buffer {
  const whole = Math.floor(packet.length / 255);
  const head = Buffer.alloc(27 + whole + 1);
  head.write('OggS', 0);
  head[5] = type;
  head.writeBigUInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(1, 14);
  head.writeUInt32LE(number, 18);
  head[26] = whole + 1;
  head.fill(255, 27, 27 + whole);
  head[27 + whole] = packet.length % 255;
  const out = Buffer.concat([head, packet]);
  let crc = 0;
  for (const byte of out) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ byte]!) >>> 0;
  out.writeUInt32LE(crc, 22);
  return out;
}

/** One packet per page. Two channels, so that a stereo packet is not mixed down before the search. */
export function ogg(packets: Uint8Array[]): Uint8Array {
  const id = Buffer.from('OpusHead\x01\x02\0\0\x80\xbb\0\0\0\0\0', 'latin1');
  const tags = Buffer.from('OpusTags\0\0\0\0\0\0\0\0', 'latin1');
  const pages = [page(id, 2, 0, 0), page(tags, 0, 0, 1)];
  let granule = 0;
  packets.forEach((packet, i) => {
    granule += opusSamples(packet);
    pages.push(page(packet, i === packets.length - 1 ? 4 : 0, granule, i + 2));
  });
  return Buffer.concat(pages);
}
