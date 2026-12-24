/**
 * The decoder of the machine. The frames of a log go through here; finished files through
 * `finished.ts`.
 */
import { ivf, ogg, opusSamples } from './containers';
import { RATE, type Decoder, type Sound, type Video } from './decoder';
import type { Picture } from './find';
import { file } from './finished';
import { lacksKeyframeCheck, refusedKeyframes } from './keyframes';
import { BASE, brokeOff, errorsOf, LIMIT_MS, PICTURE_OUT, pictures, run, soundOut, split } from './tool';

const shown = (log: string): number[] =>
  [...log.matchAll(/Parsed_a?showinfo[^\n]*? n: *\d+ [^\n]*?pts: *(-?[\d.]+)/g)].map((m) => Number(m[1]));

async function video<T>(frames: Uint8Array[], width: number, height: number, look: (picture: Picture) => T): Promise<Video<T>> {
  const results: T[] = [];
  const args = [...BASE, '-f', 'ivf', '-i', 'pipe:0', '-map', '0:v:0', '-vf', 'showinfo', ...PICTURE_OUT];
  const ran = await run('ffmpeg', args, ivf(frames, width, height), pictures(width, height, (p) => void results.push(look(p))), LIMIT_MS + frames.length * 20);
  const numbers = shown(ran.log);
  const errors = errorsOf(ran);
  if (numbers.length !== results.length) return { seen: new Map(), errors, broken: 'pictures and their numbers do not match' };
  return { seen: new Map(results.map((result, i) => [numbers[i]!, result])), errors, broken: brokeOff(ran) };
}

async function sound(packets: Uint8Array[]): Promise<Sound> {
  const chunks: Buffer[] = [];
  const args = [...BASE, '-f', 'ogg', '-i', 'pipe:0', '-map', '0:a:0', '-af', 'ashowinfo', ...soundOut(2, RATE)];
  const ran = await run('ffmpeg', args, ogg(packets), (c) => void chunks.push(c), LIMIT_MS + packets.length * 5);
  const at = new Set(shown(ran.log));
  const decoded: number[] = [];
  let granule = 0;
  packets.forEach((packet, i) => {
    const samples = opusSamples(packet);
    if (samples > 0 && at.has(granule)) decoded.push(i);
    granule += samples;
  });
  return { channels: split(chunks, 2), packets: decoded, errors: errorsOf(ran), broken: brokeOff(ran) };
}

export const ffmpeg: Decoder = { lacks: lacksKeyframeCheck, keyframes: refusedKeyframes, video, sound, file };
