/**
 * Every picture and audio stream of a finished file, over its whole length. Edit lists, priming and
 * trimming are ignored and hidden pictures asked for, and what still does not come out is a problem.
 */
import type { FileMedia } from './decoder';
import { RATE } from './decoder';
import type { Picture } from './find';
import { clockOf, parsePackets, pictureLoss, seconds, soundFrames, soundLoss, startLoss, type Packet } from './packets';
import { BASE, errorsOf, LIMIT_MS, PICTURE_OUT, pictures, run, soundOut, split } from './tool';

/** A file that runs longer needs more memory for its sound than the scan may take. */
const MAX_SECONDS = 90 * 60;
/** Bytes of decoded sound: 90 minutes of stereo and a little more, for times that lie. */
const MAX_SOUND = (MAX_SECONDS + 60) * RATE * 2 * 4;
const ALL = ['-flags', '+output_corrupt', '-flags2', '+showall+skip_manual'];

interface Stream {
  index?: number;
  codec_type?: string;
  channels?: number;
  width?: number;
  height?: number;
}

async function probe(args: string[], path: string): Promise<{ text: string; errors: string[] }> {
  const out: Buffer[] = [];
  const ran = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'pipe,file', ...args, path], null, (c) => void out.push(c), LIMIT_MS * 5);
  const errors = ran.log.split('\n').filter(Boolean).slice(0, 5);
  if (ran.code !== 0 && errors.length === 0) errors.push(`ffprobe ended with ${ran.code}`);
  return { text: Buffer.concat(out).toString('utf8'), errors };
}

export async function file(path: string, format: 'mp4' | 'webm', marked: (picture: Picture) => boolean): Promise<FileMedia> {
  const input = format === 'mp4' ? ['-f', 'mov', '-ignore_editlist', '1'] : ['-f', 'matroska'];
  const found: FileMedia = { marked: [], pictures: 0, sounds: [], empty: [], errors: [], packets: null };
  const listed = await probe([...input, '-show_entries', 'stream=index,codec_type,channels,width,height', '-of', 'json'], path);
  found.errors.push(...listed.errors);
  const streams = (JSON.parse(listed.text || '{}') as { streams?: Stream[] }).streams ?? [];
  const stored = await probe([...input, '-show_entries', 'packet=stream_index,pts_time,duration_time,size,pos,flags', '-of', 'compact=p=0'], path);
  found.errors.push(...stored.errors);
  const packets = parsePackets(stored.text);
  found.packets = packets;
  const length = seconds(packets);
  if (length > MAX_SECONDS) {
    found.errors.push(`the file runs ${Math.ceil(length / 60)} minutes: more than 90 can not be checked, nothing of it was decoded`);
    return found;
  }

  const limit = LIMIT_MS * 30;
  const of = (stream: Stream): Packet[] => packets.filter((p) => p.stream === stream.index);
  let videos = 0;
  let audios = 0;
  let soundBytes = 0;
  for (const stream of streams) {
    if (stream.codec_type === 'video') {
      const map = `v:${videos++}`;
      // The size may change on the way; every picture is scaled to the largest, so none shrinks.
      const sizes = await probe([...ALL, ...input, '-select_streams', map, '-show_entries', 'frame=width,height', '-of', 'csv=p=0'], path);
      let width = stream.width ?? 0;
      let height = stream.height ?? 0;
      for (const [, w, h] of sizes.text.matchAll(/^(\d+),(\d+)/gm)) {
        width = Math.max(width, Number(w));
        height = Math.max(height, Number(h));
      }
      if (width === 0 || height === 0) {
        found.errors.push(...sizes.errors, `stream ${map} names no picture size: its pictures can not be read`);
        continue;
      }
      const marks: boolean[] = [];
      const args = [...BASE, ...ALL, ...input, '-i', path, '-map', `0:${map}`, '-vf', `scale=${width}:${height},showinfo`, ...PICTURE_OUT];
      const ran = await run('ffmpeg', args, null, pictures(width, height, (p) => marks.push(marked(p))), limit);
      const times = [...ran.log.matchAll(/Parsed_showinfo[^\n]*? n: *\d+ [^\n]*?pts_time: *(-?[\d.]+)/g)].map((m) => Number(m[1]));
      found.errors.push(...sizes.errors, ...errorsOf(ran));
      found.errors.push(...startLoss(`stream ${map}`, of(stream)), ...pictureLoss(`stream ${map}`, of(stream).length, marks.length));
      if (times.length !== marks.length) found.errors.push('pictures and their times do not match');
      found.marked.push(...marks.flatMap((mark, i) => (mark ? [times[i] ?? 0] : [])));
      found.pictures += marks.length;
      if (marks.length === 0) found.empty.push(`stream ${map}`);
    } else if (stream.codec_type === 'audio') {
      const map = `a:${audios++}`;
      const channels = stream.channels || 1;
      const chunks: Buffer[] = [];
      const args = [...BASE, ...ALL, ...input, '-i', path, '-map', `0:${map}`, '-af', 'ashowinfo', ...soundOut(channels, RATE)];
      const keep = (chunk: Buffer): boolean => {
        soundBytes += chunk.length;
        if (soundBytes > MAX_SOUND) return false;
        chunks.push(chunk);
        return true;
      };
      const ran = await run('ffmpeg', args, null, keep, limit);
      if (soundBytes > MAX_SOUND) {
        found.errors.push(`more sound than 90 minutes of stereo at stream ${map}: too much to check`);
        return found;
      }
      const frames = soundFrames(ran.log);
      found.errors.push(...errorsOf(ran), ...soundLoss(`stream ${map}`, of(stream), frames));
      if (frames.some((f) => !Number.isFinite(f.pts))) found.errors.push(`sound without a time at stream ${map}`);
      const secondOf = clockOf(frames, RATE);
      for (const samples of split(chunks, channels)) {
        if (samples.length === 0) found.empty.push(`stream ${map}`);
        found.sounds.push({ samples, secondOf });
      }
    } else {
      found.errors.push(`a ${stream.codec_type ?? 'unnamed'} stream that is not checked`);
    }
  }
  return found;
}
