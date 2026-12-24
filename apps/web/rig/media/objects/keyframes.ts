/**
 * Whether the keyframes of a log are whole. The decoder that gives the pictures fills up what is cut
 * off and says nothing. libvpx refuses a cut keyframe, but only as the first picture of a decoder,
 * so each keyframe is an input of its own. One run takes a batch of them, because starting `ffmpeg`
 * costs more than a keyframe.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ivf } from './containers';
import { errorsOf, LIMIT_MS, run } from './tool';

export interface Refused {
  /** Number of the keyframe. */
  at: number;
  why: string;
}

/** Each input holds a decoder with its pictures: about 6 MB at 1280x720. */
const MOST = 32;
const MOST_PIXELS = MOST * 1280 * 720;
/** After so many the verdict is clear, and telling a refused one apart takes several runs. */
const ENOUGH = 20;

export function sizeOf(keyframe: Uint8Array): { width: number; height: number } {
  const view = Buffer.from(keyframe.buffer, keyframe.byteOffset, keyframe.byteLength);
  return { width: view.readUInt16LE(6) & 0x3fff, height: view.readUInt16LE(8) & 0x3fff };
}

/** Groups of neighbours that are small enough for one run. */
export function batches(pixels: number[]): number[][] {
  const out: number[][] = [];
  let sum = Infinity;
  pixels.forEach((count, i) => {
    if (sum + count > MOST_PIXELS || out[out.length - 1]!.length === MOST) {
      out.push([]);
      sum = 0;
    }
    out[out.length - 1]!.push(i);
    sum += count;
  });
  return out;
}

/**
 * Finds the refused ones by halving a batch that did not pass. `complaint` runs the numbers it is
 * given together and answers null when all of them are whole.
 */
export async function tellApart(all: number[][], complaint: (numbers: number[]) => Promise<string | null>): Promise<{ refused: Refused[]; complete: boolean }> {
  const refused: Refused[] = [];
  const open = [...all].reverse();
  for (let batch = open.pop(); batch; batch = open.pop()) {
    const why = await complaint(batch);
    if (why === null) continue;
    if (batch.length > 1) {
      const half = batch.length >> 1;
      open.push(batch.slice(half), batch.slice(0, half));
      continue;
    }
    refused.push({ at: batch[0]!, why });
    if (refused.length === ENOUGH) return { refused, complete: open.length === 0 };
  }
  return { refused, complete: true };
}

/** A whole keyframe of 16 by 16 pixels. */
const SAMPLE = Buffer.from('kAIAnQEqEAAQAABHCIWFiJmEiAICAnT0bvlxiQLg/vkRH//1fiz///Ueezv/4y0vAMeVPT3FA3v/6/7w5pbWPmqZn+A=', 'base64');

/** Tries the check on a whole and a cut keyframe: a decoder that is there but refuses nothing is no check. */
export async function lacksKeyframeCheck(): Promise<string | null> {
  const { refused } = await refusedKeyframes([SAMPLE, SAMPLE.subarray(0, 48)]);
  const whole = refused.find(({ at }) => at === 0);
  if (whole) return `libvpx does not work: ${whole.why}`;
  return refused.length === 0 ? 'libvpx takes a cut keyframe' : null;
}

/** Each keyframe alone through libvpx. */
export async function refusedKeyframes(keyframes: Uint8Array[]): Promise<{ refused: Refused[]; complete: boolean }> {
  const folder = await mkdtemp(join(tmpdir(), 'mrig-keyframes-'));
  const path = join(folder, 'batch');
  const sizes = keyframes.map(sizeOf);
  const complaint = async (numbers: number[]): Promise<string | null> => {
    const files = numbers.map((n) => {
      const copy = new Uint8Array(keyframes[n]!);
      copy[0]! |= 0x10;
      return ivf([copy], sizes[n]!.width, sizes[n]!.height);
    });
    await writeFile(path, Buffer.concat(files));
    let at = 0;
    const inputs = files.flatMap(({ length }) => {
      const from = at;
      at += length;
      return ['-protocol_whitelist', 'subfile,file', '-c:v', 'libvpx', '-threads', '1', '-f', 'ivf', '-i', `subfile,,start,${from},end,${at},,:${path}`];
    });
    const maps = numbers.flatMap((_, i) => ['-map', `${i}:v:0`]);
    const out: Buffer[] = [];
    const ran = await run(
      'ffmpeg',
      ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'level+error', '-filter_threads', '1', ...inputs, ...maps, '-vf', 'crop=1:1:0:0:exact=1', '-fps_mode', 'passthrough', '-f', 'framecrc', 'pipe:1'],
      null,
      (chunk) => void out.push(chunk),
      LIMIT_MS,
    );
    const shown = new Set([...Buffer.concat(out).toString('latin1').matchAll(/^(\d+),/gm)].map((m) => m[1]));
    const errors = errorsOf(ran);
    if (errors.length > 0) return errors.slice(0, 2).join(' ');
    return shown.size === numbers.length ? null : 'no picture came out';
  };
  try {
    return await tellApart(batches(sizes.map(({ width, height }) => width * height)), complaint);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
