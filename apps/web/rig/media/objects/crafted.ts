/** Files and logs for the self test: what no composer should write, and what is easily taken for it. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { ANA, cam, frame, plainLog, state, US } from './__tests__/writer';
import { ivf, ogg } from './containers';
import { composed, opus, pictures, vp8, type Patch } from './made';

const full: Patch = { x: 0, y: 0, width: 640, height: 360 };
const ffmpeg = (...args: string[]): void => void execFileSync('ffmpeg', ['-v', 'error', '-y', '-threads', '1', ...args], { timeout: 30_000 });

/** H.264 whose first keyframe is gone; the mark is in pictures a player never shows. */
export function leadingPictures(path: string, silence: Float32Array): void {
  composed(`${path}.a.mp4`, 640, 360, pictures(640, 360, 30, full, (i) => i >= 4 && i < 9), silence, `${path}.f32`);
  ffmpeg('-i', `${path}.a.mp4`, '-c:v', 'libx264', '-preset', 'veryfast', '-force_key_frames', '2', '-c:a', 'copy', `${path}.b.mp4`);
  ffmpeg('-i', `${path}.b.mp4`, '-c', 'copy', '-bsf:v', 'noise=drop=eq(n\\,0)', path);
}

/** VP8 with one marked picture that is flagged as not to be shown. */
export function hiddenPicture(path: string): void {
  const frames = vp8(640, 360, pictures(640, 360, 10, full, (i) => i === 5));
  const hidden = frames.map((data, i) => {
    const copy = Buffer.from(data);
    if (i === 5) copy[0]! &= ~0x10;
    return copy;
  });
  writeFileSync(`${path}.ivf`, ivf(hidden, 640, 360));
  ffmpeg('-i', `${path}.ivf`, '-c', 'copy', path);
}

/** A tone in the first 83 ms, which the head of the stream tells a player to skip with 200 ms. */
export function skippedTone(path: string): void {
  const tone = Float32Array.from({ length: 3 * 48_000 }, (_, i) => (i < 4000 ? 0.5 * Math.sin((2 * Math.PI * 1000 * i) / 48_000) : 0));
  writeFileSync(`${path}.ogg`, ogg(opus(tone)));
  ffmpeg('-i', `${path}.ogg`, '-c', 'copy', path);
  const bytes = readFileSync(path);
  bytes.writeUInt16LE(9600, bytes.indexOf('OpusHead') + 10);
  writeFileSync(path, bytes);
}

/** The same file with half a megabyte of zeros behind it. */
export function zeroSpace(path: string, from: string): void {
  const free = Buffer.alloc(449_552);
  free.writeUInt32BE(free.length, 0);
  free.write('free', 4);
  writeFileSync(path, Buffer.concat([readFileSync(from), free]));
}

interface Log {
  plain: Buffer;
  row: boolean;
  firstUs: number;
  lastUs: number;
}

/** One object with the pictures of one camera, `seq` seconds in, stored in the `order` of their numbers. */
function log(seq: number, track: number, data: Uint8Array[], row = true, lostAt = -1, order = data.map((_, i) => i)): Log {
  const firstUs = US + seq * 1_000_000;
  const records = order.map((i) => frame(track, ((data[i]![0]! & 1) === 0 ? 1 : 0) | (i === lostAt ? 2 : 0), firstUs + i * 100_000, data[i]!));
  return { plain: plainLog(state({ us: firstUs, tracks: [cam(track, ANA)] }), ...records), row, firstUs, lastUs: firstUs + (data.length - 1) * 100_000 };
}

/** Logs whose pictures build on another object, are cut, follow a loss, or are stored in a wrong order. */
export function looseLogs(): Record<'marked' | 'clean' | 'cut' | 'lossy' | 'swapped', Log[]> {
  const good = vp8(640, 360, pictures(640, 360, 6, full, () => false));
  // The mark comes in with the third picture, so only the first keyframe of this stream shows it truly.
  const late = vp8(1280, 720, pictures(1280, 720, 6, { x: 0, y: 0, width: 1280, height: 720 }, (i) => i >= 2));
  const third = vp8(640, 360, pictures(640, 360, 6, full, (i) => i === 3));
  return {
    marked: [log(0, 1, good), log(1, 1, late.slice(0, 2), false), log(2, 1, late.slice(2), true)],
    clean: [log(0, 1, good), log(1, 2, good.slice(0, 3), false), log(2, 2, good.slice(3), false)],
    cut: [log(0, 1, [good[0]!.subarray(0, -1), ...good.slice(1)])],
    lossy: [log(0, 1, good, true, 3)],
    swapped: [log(0, 1, third, true, -1, [0, 1, 2, 4, 3, 5])],
  };
}
