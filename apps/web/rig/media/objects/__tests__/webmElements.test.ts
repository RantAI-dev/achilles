import { describe, expect, test } from 'bun:test';
import { webmProblems } from '../webmElements';

const element = (id: string, ...inside: Uint8Array[]): Buffer => {
  const body = Buffer.concat(inside);
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(body.length));
  size[0] = 1;
  return Buffer.concat([Buffer.from(id, 'hex'), size, body]);
};
/** The same element with no size said, as a live writer leaves it. */
const open = (id: string, ...inside: Uint8Array[]): Buffer => Buffer.concat([Buffer.from(id, 'hex'), Buffer.from([0xff]), ...inside]);

const header = element('1a45dfa3', element('4282', Buffer.from('webm')));
const block = (lacing = 0, more: number[] = []): Buffer => element('a3', Buffer.from([0x81, 0, 0, lacing, ...more, 1, 2, 3]));
const cluster = (...blocks: Uint8Array[]): Buffer => element('1f43b675', element('e7', Buffer.from([0])), ...blocks);
const parts = [element('114d9b74', Buffer.alloc(10)), element('ec', Buffer.alloc(40)), element('1549a966'), element('1654ae6b')];
const cues = element('1c53bb6b', element('bb', element('b3', Buffer.from([0])), element('b7', Buffer.alloc(6))));
const segment = (...more: Uint8Array[]): Buffer => element('18538067', ...parts, cluster(block(), block()), cues, ...more);
const good = Buffer.concat([header, segment()]);
const seen = (bytes: Uint8Array, packets: number | null = 2): string => webmProblems(bytes, packets).join('; ');

describe('the elements of a WebM', () => {
  test('a plain file has nothing to say, also without sizes', () => {
    expect(seen(good)).toBe('');
    expect(seen(Buffer.concat([header, open('18538067', ...parts, open('1f43b675', block()), open('1f43b675', block()), cues)]))).toBe('');
  });

  test('bytes after the segment, and unknown elements at the top', () => {
    expect(seen(Buffer.concat([good, good]))).toContain('after the segment');
    expect(seen(Buffer.concat([good, Buffer.from('ftyp')]))).toContain('after the segment');
    expect(seen(Buffer.concat([header, element('a3', Buffer.from('x')), segment()]))).toContain('an unknown element');
    expect(seen(Buffer.concat([header, open('18538067', ...parts, cluster(block(), block())), good]))).toContain('an unknown element');
  });

  test('unknown elements, attachments and extra picture data inside', () => {
    expect(seen(Buffer.concat([header, segment(element('1941a469', Buffer.alloc(4)))]))).toContain('an unknown element');
    expect(seen(Buffer.concat([header, segment(cluster(element('a0', element('75a1'))))]))).toContain('an unknown element');
  });

  test('void space is small and zero, other elements small', () => {
    expect(seen(Buffer.concat([header, segment(element('ec', Buffer.from([1])))]))).toContain('void');
    expect(seen(Buffer.concat([header, segment(element('ec', Buffer.alloc(5000)))]))).toContain('void');
    expect(seen(Buffer.concat([header, segment(element('1254c367', Buffer.alloc(5000)))]))).toContain('more than');
  });

  test('every block is a packet that was read', () => {
    expect(seen(good, 1)).toContain('2 frames stored in blocks, 1 packets');
    const laced = Buffer.concat([header, segment(cluster(block(0x04, [2]), element('a0', element('a1', Buffer.from([0x82, 0, 0, 0, 9])))))]);
    expect(seen(laced, 6)).toBe('');
  });

  test('cut short', () => {
    expect(seen(good.subarray(0, good.length - 1), null)).toContain('after the segment');
  });
});
