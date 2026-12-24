/** The decoder of the machine: `ffmpeg`, one thread, a time limit, nothing but pipes and the one file. */
import { spawn } from 'node:child_process';
import { ivf, ogg, opusSamples } from './containers';
import { RATE, type Decoder, type FileMedia, type Sound, type Video } from './decoder';
import type { Picture } from './find';

const BASE = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'level+info', '-threads', '1', '-filter_threads', '1', '-protocol_whitelist', 'pipe,file'];
const LIMIT_MS = 120_000;

interface Ran {
  code: number | null;
  log: string;
}

function run(program: string, args: string[], input: Uint8Array | null, data: (chunk: Buffer) => void, limit: number): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const log: Buffer[] = [];
    const timer = setTimeout(() => {
      log.push(Buffer.from(`\n[error] ran longer than ${limit} ms\n`));
      child.kill('SIGKILL');
    }, limit);
    child.stdout.on('data', data);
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

/** Error lines without addresses, each once. */
/** 69 is how `ffmpeg` ends when many packets did not decode; it has read them all then. */
const brokeOff = ({ code }: Ran): string | null => (code === 0 || code === 69 ? null : `ffmpeg was stopped or gave up (${code ?? 'killed'})`);

function errorsOf({ code, log }: Ran): string[] {
  const lines = log.split('\n').filter((line) => /\[(error|fatal|panic)\]/.test(line));
  const clean = [...new Set(lines.map((line) => line.replace(/\[[^\]]* @ 0x[0-9a-f]+\] /g, '').trim()))].slice(0, 5);
  if (code !== 0 && clean.length === 0) clean.push(`ffmpeg ended with ${code}`);
  return clean;
}

/** Cuts the raw 4:2:0 output into pictures. */
function pictures(width: number, height: number, each: (picture: Picture) => void): (chunk: Buffer) => void {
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

const shown = (log: string, field: 'pts' | 'pts_time'): number[] =>
  [...log.matchAll(new RegExp(`Parsed_a?showinfo[^\\n]*? n: *\\d+ [^\\n]*?${field}: *(-?[\\d.]+)`, 'g'))].map((m) => Number(m[1]));

const PICTURE_OUT = ['-fps_mode', 'passthrough', '-threads', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1'];
const soundOut = (channels: number): string[] => ['-threads', '1', '-ac', String(channels), '-ar', String(RATE), '-f', 'f32le', 'pipe:1'];

function split(raw: Buffer, channels: number): Float32Array[] {
  const all = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % (4 * channels))));
  return Array.from({ length: channels }, (_, c) => Float32Array.from({ length: all.length / channels }, (_, i) => all[i * channels + c]!));
}

async function video<T>(frames: Uint8Array[], width: number, height: number, look: (picture: Picture) => T): Promise<Video<T>> {
  const results: T[] = [];
  const args = [...BASE, '-f', 'ivf', '-i', 'pipe:0', '-map', '0:v:0', '-vf', 'showinfo', ...PICTURE_OUT];
  const ran = await run('ffmpeg', args, ivf(frames, width, height), pictures(width, height, (p) => results.push(look(p))), LIMIT_MS + frames.length * 20);
  const numbers = shown(ran.log, 'pts');
  const errors = errorsOf(ran);
  if (numbers.length !== results.length) return { seen: new Map(), errors, broken: 'pictures and their numbers do not match' };
  return { seen: new Map(results.map((result, i) => [numbers[i]!, result])), errors, broken: brokeOff(ran) };
}

async function sound(packets: Uint8Array[]): Promise<Sound> {
  const chunks: Buffer[] = [];
  const args = [...BASE, '-f', 'ogg', '-i', 'pipe:0', '-map', '0:a:0', '-af', 'ashowinfo', ...soundOut(2)];
  const ran = await run('ffmpeg', args, ogg(packets), (c) => chunks.push(c), LIMIT_MS + packets.length * 5);
  const at = new Set(shown(ran.log, 'pts'));
  const decoded: number[] = [];
  let granule = 0;
  packets.forEach((packet, i) => {
    const samples = opusSamples(packet);
    if (samples > 0 && at.has(granule)) decoded.push(i);
    granule += samples;
  });
  return { channels: split(Buffer.concat(chunks), 2), packets: decoded, errors: errorsOf(ran), broken: brokeOff(ran) };
}

interface Stream {
  codec_type?: string;
  channels?: number;
  width?: number;
  height?: number;
}

async function probe(args: string[], path: string): Promise<{ text: string; errors: string[] }> {
  const out: Buffer[] = [];
  const ran = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'pipe,file', ...args, path], null, (c) => out.push(c), LIMIT_MS * 5);
  const errors = ran.log.split('\n').filter(Boolean).slice(0, 5);
  if (ran.code !== 0 && errors.length === 0) errors.push(`ffprobe ended with ${ran.code}`);
  return { text: Buffer.concat(out).toString('utf8'), errors };
}

/** Every picture and audio stream of a finished file, over its whole length, edit lists ignored. */
async function file(path: string, format: 'mp4' | 'webm', marked: (picture: Picture) => boolean): Promise<FileMedia> {
  const input = format === 'mp4' ? ['-f', 'mov', '-ignore_editlist', '1'] : ['-f', 'matroska'];
  const found: FileMedia = { marked: [], pictures: 0, sounds: [], empty: [], errors: [] };
  const listed = await probe([...input, '-show_entries', 'stream=codec_type,channels,width,height', '-of', 'json'], path);
  found.errors.push(...listed.errors);
  const streams = (JSON.parse(listed.text || '{}') as { streams?: Stream[] }).streams ?? [];
  const limit = LIMIT_MS * 30;
  let videos = 0;
  let audios = 0;
  for (const stream of streams) {
    if (stream.codec_type === 'video') {
      const map = `v:${videos++}`;
      // The size may change on the way; every picture is scaled to the largest, so none shrinks.
      const sizes = await probe([...input, '-select_streams', map, '-show_entries', 'frame=width,height', '-of', 'csv=p=0'], path);
      let width = stream.width ?? 0;
      let height = stream.height ?? 0;
      for (const [, w, h] of sizes.text.matchAll(/^(\d+),(\d+)/gm)) {
        width = Math.max(width, Number(w));
        height = Math.max(height, Number(h));
      }
      const marks: boolean[] = [];
      const args = [...BASE, ...input, '-i', path, '-map', `0:${map}`, '-vf', `scale=${width}:${height},showinfo`, ...PICTURE_OUT];
      const ran = await run('ffmpeg', args, null, pictures(width, height, (p) => marks.push(marked(p))), limit);
      const times = shown(ran.log, 'pts_time');
      found.errors.push(...sizes.errors, ...errorsOf(ran));
      if (times.length !== marks.length) found.errors.push('pictures and their times do not match');
      found.marked.push(...marks.flatMap((mark, i) => (mark ? [times[i] ?? 0] : [])));
      found.pictures += marks.length;
      if (marks.length === 0) found.empty.push(`stream ${map}`);
    } else if (stream.codec_type === 'audio') {
      const map = `a:${audios++}`;
      const channels = stream.channels || 1;
      const chunks: Buffer[] = [];
      const args = [...BASE, ...input, '-i', path, '-map', `0:${map}`, '-af', 'ashowinfo', ...soundOut(channels)];
      const ran = await run('ffmpeg', args, null, (c) => chunks.push(c), limit);
      found.errors.push(...errorsOf(ran));
      const start = shown(ran.log, 'pts_time')[0] ?? 0;
      for (const samples of split(Buffer.concat(chunks), channels)) {
        if (samples.length === 0) found.empty.push(`stream ${map}`);
        found.sounds.push({ start, samples });
      }
    } else {
      found.errors.push(`a ${stream.codec_type ?? 'unnamed'} stream that is not checked`);
    }
  }
  return found;
}

export const ffmpeg: Decoder = { video, sound, file };
