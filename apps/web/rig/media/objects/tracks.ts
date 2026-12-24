/**
 * The media of the logs. The frames of one track are decoded as one stream across objects, and each
 * result is counted to the object that holds the frame.
 */
import { inOrder, type Opened } from './across';
import { opusSamples } from './containers';
import { RATE, type Decoder } from './decoder';
import { findTone, hasMagenta } from './find';
import type { Findings, ObjectResult } from './findings';
import type { Frame } from './mlog';

interface Item {
  object: ObjectResult;
  frame: Frame;
  /** False for a frame decoded only so that a later one has what it builds on. */
  own: boolean;
  /** A mark in this frame may be there. */
  may: boolean;
}

export type MayShow = (log: Opened, frame: Frame) => boolean;

/**
 * One chain per track of one worker. An upload without a row may repeat counted frames, so it gets
 * chains of its own, each led by the counted frames before it.
 */
function chains(logs: Opened[], results: Map<string, ObjectResult>, mayShow: MayShow): Item[][] {
  const counted = new Map<string, { seq: number; item: Item }[]>();
  const out: Item[][] = [];
  const keyOf = (o: Opened, track: number): string => `${o.name.recording}/${o.name.fence}/${track}`;
  for (const o of [...logs].sort(inOrder)) {
    if (!o.counted) continue;
    for (const frame of o.log.frames) {
      const chain = counted.get(keyOf(o, frame.track)) ?? [];
      chain.push({ seq: o.name.seq, item: { object: results.get(o.object)!, frame, own: true, may: mayShow(o, frame) } });
      counted.set(keyOf(o, frame.track), chain);
    }
  }
  for (const chain of counted.values()) out.push(chain.map((c) => c.item));
  for (const o of logs.filter((l) => !l.counted)) {
    for (const n of new Set(o.log.frames.map((f) => f.track))) {
      const before = (counted.get(keyOf(o, n)) ?? []).filter((c) => c.seq < o.name.seq).map((c) => ({ ...c.item, own: false }));
      out.push([...before, ...o.log.frames.filter((f) => f.track === n).map((frame) => ({ object: results.get(o.object)!, frame, own: true, may: mayShow(o, frame) }))]);
    }
  }
  return out;
}

/**
 * A frame that does not decode fails the scan. The one excuse is for a picture that builds on
 * earlier ones: with the loss mark, directly after it, or behind such a picture that failed. A
 * keyframe needs no earlier frame and a sound packet stands alone, so neither is ever excused, and
 * neither is a track that gave nothing at all.
 */
function judgeFailed(chain: Item[], decoded: boolean[], findings: Findings): void {
  if (!chain.some((item, i) => item.own && decoded[i])) {
    findings.problem(chain[chain.length - 1]!.object.name, `nothing of a ${chain[0]!.frame.kind} track decodes`);
  }
  let excused = false;
  chain.forEach(({ object, frame, own }, i) => {
    const builds = frame.kind === 'video' && !frame.keyframe;
    excused = !decoded[i] && builds && (excused || frame.lostBefore || chain[i - 1]?.frame.lostBefore === true);
    if (decoded[i] || !own) return;
    if (excused) findings.excused.set(object.name, (findings.excused.get(object.name) ?? 0) + 1);
    else findings.problem(object.name, `a ${frame.kind} frame at offset ${frame.offset} does not decode`);
  });
}

async function videoChain(chain: Item[], decoder: Decoder, findings: Findings): Promise<void> {
  const decoded = chain.map(() => false);
  // A new size starts a new stream. What comes before the first keyframe has no size and no picture.
  const parts: { from: number; to: number; width: number; height: number }[] = [];
  chain.forEach(({ frame }, i) => {
    let last = parts[parts.length - 1];
    if (frame.keyframe) {
      const view = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
      const width = view.readUInt16LE(6) & 0x3fff;
      const height = view.readUInt16LE(8) & 0x3fff;
      if (!last || last.width !== width || last.height !== height) {
        last = { from: i, to: i, width, height };
        parts.push(last);
      }
    }
    if (last) last.to = i + 1;
  });
  for (const { from, to, width, height } of parts) {
    // Each frame is marked as one to show: a hidden frame holds a picture all the same.
    const frames = chain.slice(from, to).map(({ frame }) => {
      const copy = new Uint8Array(frame.data);
      copy[0]! |= 0x10;
      return copy;
    });
    const got = await decoder.video(frames, width, height, hasMagenta);
    for (const [i, marked] of got.seen) {
      const item = chain[from + i];
      if (!item) continue;
      decoded[from + i] = true;
      if (!item.own) continue;
      item.object.pictures++;
      if (marked) findings.hit(item.object.name, 'magenta', `picture at offset ${item.frame.offset}`, { us: item.frame.us, may: item.may });
    }
    if (got.broken) findings.problem(chain[from]!.object.name, got.broken);
    for (const why of got.errors) findings.decoderError(chain[from]!.object.name, why);
    // An error that cost no frame is one all the same.
    if (got.seen.size === frames.length) for (const why of got.errors) findings.problem(chain[from]!.object.name, why);
  }
  judgeFailed(chain, decoded, findings);
}

async function soundChain(chain: Item[], decoder: Decoder, findings: Findings): Promise<void> {
  const got = await decoder.sound(chain.map((item) => item.frame.data));
  const decoded = chain.map(() => false);
  /** For each decoded packet the sample it ends at. */
  const ends: { end: number; item: Item }[] = [];
  let end = 0;
  for (const i of got.packets) {
    const item = chain[i]!;
    decoded[i] = true;
    end += (opusSamples(item.frame.data) * RATE) / 48_000;
    ends.push({ end, item });
    if (item.own) item.object.sounds++;
  }
  if (got.broken) findings.problem(chain[0]!.object.name, got.broken);
  for (const why of got.errors) findings.decoderError(chain[0]!.object.name, why);
  if (got.packets.length === chain.length) for (const why of got.errors) findings.problem(chain[0]!.object.name, why);
  for (const channel of got.channels) {
    if (channel.length < end - RATE / 50) findings.problem(chain[0]!.object.name, 'less sound came out than the packets hold');
    let at = 0;
    const marked = new Set<Item>();
    for (const sample of findTone(channel, RATE)) {
      while (at < ends.length - 1 && ends[at]!.end <= sample) at++;
      const item = ends[at]?.item;
      if (item?.own) marked.add(item);
    }
    for (const item of marked) findings.hit(item.object.name, 'tone', `packet at offset ${item.frame.offset}`, { us: item.frame.us, may: item.may });
  }
  judgeFailed(chain, decoded, findings);
}

/** Decodes every frame. A track that is named but gave nothing is a problem of its own. */
export async function scanTracks(
  logs: Opened[],
  results: Map<string, ObjectResult>,
  decoder: Decoder,
  findings: Findings,
  mayShow: MayShow,
): Promise<void> {
  const named = new Map<string, string>();
  const framed = new Set<string>();
  for (const { object, name, log } of logs) {
    const fence = `${name.recording}/${name.fence}`;
    for (const step of log.tracks) if (step.what === 'declare') named.set(`${fence}/${step.n}`, object);
    for (const frame of log.frames) framed.add(`${fence}/${frame.track}`);
  }
  for (const [key, object] of named) {
    if (!framed.has(key)) findings.problem(object, `track ${key.slice(key.lastIndexOf('/') + 1)} is empty`);
  }
  for (const chain of chains(logs, results, mayShow)) {
    if (chain[0]!.frame.kind === 'video') await videoChain(chain, decoder, findings);
    else await soundChain(chain, decoder, findings);
  }
}
