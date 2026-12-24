/** Finished files for the self test that no composer should write, each hiding a mark from a player. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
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
