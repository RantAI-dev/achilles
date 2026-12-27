import { describe, expect, test } from 'bun:test';
import { mp4Problems } from '../mp4Boxes';
import type { Packet } from '../packets';

const word = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
};
const box = (type: string, ...inside: Uint8Array[]): Buffer => {
  const body = Buffer.concat(inside);
  return Buffer.concat([word(body.length + 8), Buffer.from(type, 'latin1'), body]);
};
/** A table box: version and flags, the number of entries, then 4 bytes for each. */
const table = (type: string, entries: number, ...more: Uint8Array[]): Buffer => box(type, word(0), word(entries), Buffer.alloc(4 * entries), ...more);
const sizes = (count: number, ...more: Uint8Array[]): Buffer => box('stsz', word(0), word(0), word(count), Buffer.alloc(4 * count), ...more);

const ftyp = box('ftyp', Buffer.from('isom'), word(0));
const media = box('mdat', Buffer.alloc(30, 7));
const trak = (count: number, ...more: Uint8Array[]): Buffer =>
  box('trak', box('tkhd', Buffer.alloc(84)), box('mdia', box('minf', box('stbl', box('stsd', Buffer.alloc(20)), sizes(count), table('stco', 1), ...more))));
const moov = (...inside: Uint8Array[]): Buffer => box('moov', box('mvhd', Buffer.alloc(100)), trak(3), ...inside);
const good = Buffer.concat([ftyp, box('free'), media, moov()]);

/** Three samples of 10 bytes that fill the media data. */
const start = ftyp.length + 8 + 8;
const samples: Packet[] = [0, 1, 2].map((i) => ({ stream: 0, pts: i, duration: 1, size: 10, pos: start + 10 * i, key: true }));
const seen = (bytes: Uint8Array, packets: Packet[] | null = samples): string => mp4Problems(bytes, packets).join('; ');
const after = (...more: Uint8Array[]): string => seen(Buffer.concat([good, ...more]));

describe('the boxes of an MP4', () => {
  test('a plain file has nothing to say', () => {
    expect(seen(good)).toBe('');
    expect(seen(good, null)).toBe('');
  });

  test('the index behind a fragmented file names each track', () => {
    const index = box('tfra', Buffer.alloc(16));
    expect(after(box('mfra', index, index, box('mfro', Buffer.alloc(8))))).toBe('');
  });

  test('a second file behind the first, or bytes that are no box', () => {
    expect(after(ftyp)).toContain('a second ftyp');
    expect(after(moov())).toContain('a second moov');
    expect(after(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5]))).toContain('after the last box');
    expect(after(Buffer.from([0, 0, 0]))).toContain('after the last box');
    expect(seen(good.subarray(0, good.length - 1))).toContain('after the last box');
  });

  test('a box nobody knows, at the top or inside', () => {
    expect(after(box('uuid', Buffer.alloc(8)))).toContain('an unknown box');
    const hidden = Buffer.concat([ftyp, box('free'), media, moov(box('blob', Buffer.alloc(8)))]);
    expect(seen(hidden)).toContain('an unknown box');
  });

  test('free space is all zero, whatever its size and place', () => {
    expect(after(box('free', Buffer.alloc(100)))).toBe('');
    expect(after(box('free', Buffer.alloc(449_552)))).toBe('');
    const last = Buffer.alloc(449_552);
    last[last.length - 1] = 1;
    expect(after(box('free', last))).toContain('free space');
    expect(after(box('skip', Buffer.from([0, 0, 1])))).toContain('free space');
    expect(seen(Buffer.concat([ftyp, box('free'), media, moov(box('free', Buffer.from('x')))]))).toContain('free space');
  });

  test('a colour box in the entry of the picture', () => {
    const colr = box('colr', Buffer.from('nclx'), Buffer.from([0, 1, 0, 1, 0, 1, 0]));
    const entry = box('avc1', Buffer.alloc(78), box('avcC', Buffer.alloc(40)), colr);
    const inside = (of: Uint8Array): string =>
      seen(Buffer.concat([ftyp, box('free'), media, moov(box('trak', box('mdia', box('minf', box('stbl', box('stsd', word(0), word(1), of))))))]));
    expect(inside(entry)).toBe('');
    expect(inside(box('avc1', Buffer.alloc(78), box('colr', Buffer.alloc(5000))))).toContain('more than');
  });

  test('media data holds nothing but samples', () => {
    expect(seen(good, samples.slice(0, 2))).toContain('10 bytes of media data');
    expect(seen(good, [samples[0]!, samples[2]!, samples[2]!])).toContain('10 bytes of media data');
    const more = Buffer.concat([ftyp, box('free'), box('mdat', Buffer.alloc(31)), moov()]);
    expect(seen(more)).toContain('1 bytes of media data');
    expect(after(box('mdat', Buffer.alloc(4)))).toContain('4 bytes of media data');
  });

  test('every sample of the tables was read', () => {
    const four = [...samples, { ...samples[0]! }];
    expect(seen(good, four)).toContain('3 samples in the tables, 4 packets');
  });

  test('a box holds no more than its entries need, and is there once', () => {
    const withBox = (inside: Uint8Array): string => seen(Buffer.concat([ftyp, box('free'), media, moov(inside)]));
    expect(withBox(box('udta', Buffer.alloc(100)))).toBe('');
    expect(withBox(box('udta', Buffer.alloc(5000)))).toContain('more than');
    expect(withBox(box('trak', box('mdia', box('minf', box('stbl', table('stco', 1, Buffer.alloc(9)))))))).toContain('more than');
    expect(withBox(box('trak', box('mdia', box('minf', box('stbl', sizes(0, Buffer.alloc(9)))))))).toContain('more than');
    expect(withBox(Buffer.concat([box('udta'), box('udta')]))).toContain('appears twice');
  });
});
