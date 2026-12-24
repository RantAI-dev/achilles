/** Runs of `ffmpeg` and `ffprobe` of the machine: one thread, a time limit, pipes and the one file. */
import { spawn } from 'node:child_process';
import type { Picture } from './find';

export const BASE = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'level+info', '-threads', '1', '-filter_threads', '1', '-protocol_whitelist', 'pipe,file'];
export const LIMIT_MS = 120_000;

export interface Ran {
  code: number | null;
  log: string;
}

/** `data` returning false stops the run. */
export function run(program: string, args: string[], input: Uint8Array | null, data: (chunk: Buffer) => boolean | void, limit: number): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const log: Buffer[] = [];
    const timer = setTimeout(() => {
      log.push(Buffer.from(`\n[error] ran longer than ${limit} ms\n`));
      child.kill('SIGKILL');
    }, limit);
    child.stdout.on('data', (chunk: Buffer) => {
      if (data(chunk) === false) child.kill('SIGKILL');
    });
    child.stderr.on('data', (chunk: Buffer) => log.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, log: Buffer.concat(log).toString('utf8') });
    });
    child.stdin.end(input ?? undefined);
  });
}

/** 69 is how `ffmpeg` ends when many packets did not decode; it has read them all then. */
export const brokeOff = ({ code }: Ran): string | null => (code === 0 || code === 69 ? null : `ffmpeg was stopped or gave up (${code ?? 'killed'})`);

/** Error lines without addresses, each once. */
export function errorsOf({ code, log }: Ran): string[] {
  const lines = log.split('\n').filter((line) => /\[(error|fatal|panic)\]/.test(line));
  const clean = [...new Set(lines.map((line) => line.replace(/\[[^\]]* @ 0x[0-9a-f]+\] /g, '').trim()))];
  if (code !== 0 && clean.length === 0) clean.push(`ffmpeg ended with ${code}`);
  return clean;
}

/** Cuts the raw 4:2:0 output into pictures. */
export function pictures(width: number, height: number, each: (picture: Picture) => void): (chunk: Buffer) => void {
  const luma = width * height;
  const chroma = ((width + 1) >> 1) * ((height + 1) >> 1);
  const frame = Buffer.alloc(luma + 2 * chroma);
  let filled = 0;
  return (chunk) => {
    for (let at = 0; at < chunk.length; ) {
      const took = chunk.copy(frame, filled, at);
      at += took;
      filled += took;
      if (filled === frame.length) {
        each({ width, height, u: frame.subarray(luma, luma + chroma), v: frame.subarray(luma + chroma) });
        filled = 0;
      }
    }
  };
}

export const PICTURE_OUT = ['-fps_mode', 'passthrough', '-threads', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1'];
export const soundOut = (channels: number, rate: number): string[] => ['-threads', '1', '-ac', String(channels), '-ar', String(rate), '-f', 'f32le', 'pipe:1'];

/** The interleaved floats of `chunks` as one array per channel. The chunks are used up. */
export function split(chunks: Buffer[], channels: number): Float32Array[] {
  const frames = Math.floor(chunks.reduce((sum, c) => sum + c.length, 0) / (4 * channels));
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  let sample = 0;
  let rest: Buffer = Buffer.alloc(0);
  chunks.reverse();
  for (let chunk = chunks.pop(); chunk; chunk = chunks.pop()) {
    const joined = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let at = 0;
    for (; at + 4 <= joined.length && sample < frames * channels; at += 4, sample++) {
      out[sample % channels]![(sample / channels) | 0] = joined.readFloatLE(at);
    }
    rest = joined.subarray(at);
  }
  return out;
}
