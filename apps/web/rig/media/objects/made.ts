/** Real pictures and sound for the self test, encoded by `ffmpeg` as a browser and a composer would. */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { melodySample } from '../signal/melody';

export const AUDIO_RATE = 48_000;
export const FPS = 10;

function encode(input: string[], raw: Uint8Array, output: string[]): Buffer {
  return execFileSync('ffmpeg', ['-v', 'error', '-threads', '1', ...input, '-i', 'pipe:0', '-threads', '1', ...output, 'pipe:1'], {
    input: raw,
    maxBuffer: 1 << 28,
    timeout: 30_000,
  });
}

export interface Patch {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Moving shapes, and `#ff00ff` in `patch` for the pictures `marked` says. */
export function pictures(width: number, height: number, count: number, patch: Patch, marked: (i: number) => boolean): Buffer {
  const out = Buffer.alloc(width * height * 3 * count);
  for (let i = 0; i < count; i++) {
    const frame = out.subarray(i * width * height * 3);
    const mark = marked(i);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 3;
        const inside = mark && x >= patch.x && x < patch.x + patch.width && y >= patch.y && y < patch.y + patch.height;
        frame[at] = inside ? 255 : ((x + i * 8) >> 2) & 255;
        frame[at + 1] = inside ? 0 : ((y + i * 4) >> 1) & 255;
        frame[at + 2] = inside ? 255 : (((x >> 6) + (y >> 6)) & 1) * 120;
      }
    }
  }
  return out;
}

const rawVideo = (width: number, height: number): string[] => ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-r', String(FPS)];
const rawAudio = ['-f', 'f32le', '-ar', String(AUDIO_RATE), '-ac', '1'];
const bytes = (samples: Float32Array): Uint8Array => new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);

export function vp8(width: number, height: number, raw: Buffer): Buffer[] {
  const file = encode(rawVideo(width, height), raw, ['-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '600k', '-g', '1000', '-auto-alt-ref', '0', '-pix_fmt', 'yuv420p', '-f', 'ivf']);
  const frames: Buffer[] = [];
  for (let at = 32; at < file.length; at += 12 + file.readUInt32LE(at)) frames.push(file.subarray(at + 12, at + 12 + file.readUInt32LE(at)));
  return frames;
}

/** Packets of 20 ms. */
export function opus(samples: Float32Array): Buffer[] {
  const file = encode(rawAudio, bytes(samples), ['-c:a', 'libopus', '-b:a', '32k', '-frame_duration', '20', '-f', 'ogg']);
  const packets: Buffer[] = [];
  let parts: Buffer[] = [];
  for (let at = 0; at < file.length; ) {
    const table = file.subarray(at + 27, at + 27 + file[at + 26]!);
    let from = at + 27 + table.length;
    for (const length of table) {
      parts.push(file.subarray(from, from + length));
      from += length;
      if (length < 255) {
        packets.push(Buffer.concat(parts));
        parts = [];
      }
    }
    at = from;
  }
  return packets.slice(2);
}

export function voices(seconds: number, persons: number[]): Float32Array {
  const out = new Float32Array(seconds * AUDIO_RATE);
  persons.forEach((person, k) => {
    for (let i = 0; i < out.length; i++) out[i]! += melodySample(person, i + k * 977, AUDIO_RATE) / persons.length;
  });
  return out;
}

/** 1000 Hz half a second on and half a second off. */
export function pulses(seconds: number, amplitude: number): Float32Array {
  return Float32Array.from({ length: seconds * AUDIO_RATE }, (_, i) =>
    i % AUDIO_RATE < AUDIO_RATE / 2 ? amplitude * Math.sin((2 * Math.PI * 1000 * i) / AUDIO_RATE) : 0);
}

/** One 40 ms burst at full level, `at` seconds in. */
export function burst(seconds: number, at: number): Float32Array {
  const from = Math.round(at * AUDIO_RATE);
  return Float32Array.from({ length: seconds * AUDIO_RATE }, (_, i) =>
    i >= from && i < from + AUDIO_RATE * 0.04 ? 0.5 * Math.sin((2 * Math.PI * 1000 * i) / AUDIO_RATE) : 0);
}

export const mix = (a: Float32Array, b: Float32Array): Float32Array => a.map((x, i) => x + (b[i] ?? 0));

export const rms = (samples: Float32Array): number => Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);

/** A finished file as a composer writes it. Sound goes through the file `scratch`. */
export function composed(path: string, width: number, height: number, raw: Buffer, samples: Float32Array, scratch: string): void {
  writeFileSync(scratch, bytes(samples));
  const codecs = path.endsWith('.mp4')
    ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-c:a', 'aac', '-b:a', '64k']
    : ['-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '800k', '-c:a', 'libopus', '-b:a', '48k'];
  execFileSync('ffmpeg', ['-v', 'error', '-threads', '1', ...rawVideo(width, height), '-i', 'pipe:0', ...rawAudio, '-i', scratch,
    '-threads', '1', '-pix_fmt', 'yuv420p', ...codecs, path], { input: raw, timeout: 30_000 });
}
