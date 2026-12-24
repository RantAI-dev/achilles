/**
 * The media of the logs. The frames of one track are decoded as one stream across objects, and each
 * result is counted to the object that holds the frame.
 */
import type { Opened } from './across';
import { chains, type Item, type Link, type MayShow } from './chains';
import { opusSamples } from './containers';
import { RATE, type Decoder } from './decoder';
import { findTone, hasMagenta } from './find';
import type { Findings, ObjectResult } from './findings';
import { sizeOf } from './keyframes';
import { checkOrder } from './order';

/** What became of the frames of one chain, for every item that stores one of them. */
function settle(chain: Link[], decoded: boolean[], findings: Findings): void {
  const { object, frame } = chain[chain.length - 1]![0]!;
  if (!decoded.includes(true)) findings.problem(object.name, `nothing of a ${frame.kind} track decodes`);
  let behindLoss = false;
  chain.forEach((link, i) => {
    const { frame } = link[0]!;
    // A keyframe needs no earlier picture and a sound packet stands alone.
    behindLoss = frame.kind === 'video' && !frame.keyframe && (behindLoss || link.some((item) => item.frame.lostBefore));
    for (const item of link) {
      if (decoded[i]) item.decoded = true;
      else item.failed = true;
      item.behindLoss ||= behindLoss;
    }
  });
}

async function videoChain(chain: Link[], decoder: Decoder, findings: Findings): Promise<void> {
  const decoded = chain.map(() => false);
  // A new size starts a new stream. What comes before the first keyframe has no size and no picture.
  const parts: { from: number; to: number; width: number; height: number }[] = [];
  chain.forEach(([item], i) => {
    const { frame } = item!;
    let last = parts[parts.length - 1];
    if (frame.keyframe) {
      const size = sizeOf(frame.data);
      if (!last || last.width !== size.width || last.height !== size.height) {
        last = { from: i, to: i, ...size };
        parts.push(last);
      }
    }
    if (last) last.to = i + 1;
  });
  for (const { from, to, width, height } of parts) {
    // Each frame is marked as one to show: a hidden frame holds a picture all the same.
    const frames = chain.slice(from, to).map(([item]) => {
      const copy = new Uint8Array(item!.frame.data);
      copy[0]! |= 0x10;
      return copy;
    });
    const got = await decoder.video(frames, width, height, hasMagenta);
    for (const [i, marked] of got.seen) {
      const link = chain[from + i];
      if (!link) continue;
      decoded[from + i] = true;
      if (marked) for (const item of link) item.marked = true;
    }
    const first = chain[from]![0]!.object.name;
    if (got.broken) findings.problem(first, got.broken);
    // An error that cost no frame is one all the same.
    for (const why of got.errors) findings.problem(first, why);
  }
  settle(chain, decoded, findings);
}

async function soundChain(chain: Link[], decoder: Decoder, findings: Findings): Promise<void> {
  const got = await decoder.sound(chain.map(([item]) => item!.frame.data));
  const decoded = chain.map(() => false);
  /** For each decoded packet the sample it ends at. */
  const ends: { end: number; link: Link }[] = [];
  let end = 0;
  for (const i of got.packets) {
    const link = chain[i]!;
    decoded[i] = true;
    end += (opusSamples(link[0]!.frame.data) * RATE) / 48_000;
    ends.push({ end, link });
  }
  const first = chain[0]![0]!.object.name;
  if (got.broken) findings.problem(first, got.broken);
  for (const why of got.errors) findings.problem(first, why);
  for (const channel of got.channels) {
    if (channel.length < end - RATE / 50) findings.problem(first, 'less sound came out than the packets hold');
    let at = 0;
    for (const sample of findTone(channel, RATE)) {
      while (at < ends.length - 1 && ends[at]!.end <= sample) at++;
      for (const item of ends[at]?.link ?? []) item.marked = true;
    }
  }
  settle(chain, decoded, findings);
}

/** Says once of each stored frame what its chains gave. One chain is enough for a mark or a failure. */
function report(items: Iterable<Item>, findings: Findings): void {
  for (const { object, frame, may, decoded, failed, behindLoss, marked } of items) {
    const picture = frame.kind === 'video';
    if (decoded && picture) object.pictures++;
    if (decoded && !picture) object.sounds++;
    if (failed) findings.problem(object.name, `a ${frame.kind} frame at offset ${frame.offset} does not decode`);
    if (behindLoss) findings.behindLoss.set(object.name, (findings.behindLoss.get(object.name) ?? 0) + 1);
    if (marked && picture) findings.hit(object.name, 'magenta', `picture at offset ${frame.offset}`, { us: frame.us, may });
    if (marked && !picture) findings.hit(object.name, 'tone', `packet at offset ${frame.offset}`, { us: frame.us, may });
  }
}

/** A cut keyframe decodes without a word in `videoChain`, so each is also checked for being whole. */
export async function scanKeyframes(logs: Opened[], decoder: Decoder, findings: Findings): Promise<void> {
  const all = logs.flatMap(({ object, log }) => log.frames.filter((f) => f.kind === 'video' && f.keyframe).map((frame) => ({ object, frame })));
  if (all.length === 0) return;
  const { refused, complete } = await decoder.keyframes(all.map(({ frame }) => frame.data));
  for (const { at, why } of refused) {
    const { object, frame } = all[at]!;
    findings.problem(object, `the keyframe at offset ${frame.offset} is not whole: ${why}`);
  }
  if (!complete) findings.problem(all[0]!.object, `after ${refused.length} keyframes that are not whole the rest was not checked`);
}

/** Decodes every frame. A track that gave nothing is a problem, unless it was muted all the time. */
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
    for (const n of log.unmuted) named.set(`${fence}/${n}`, object);
    for (const frame of log.frames) framed.add(`${fence}/${frame.track}`);
  }
  for (const [key, object] of named) {
    if (!framed.has(key)) findings.problem(object, `track ${key.slice(key.lastIndexOf('/') + 1)} is empty`);
  }
  const items = new Set<Item>();
  const ordered = chains(logs, results, mayShow);
  for (const { object, rule, offset, why } of checkOrder(logs, ordered)) findings.problem(object, `rule ${rule} at offset ${offset}: ${why}`);
  for (const chain of ordered) {
    for (const link of chain) for (const item of link) items.add(item);
    if (chain[0]![0]!.frame.kind === 'video') await videoChain(chain, decoder, findings);
    else await soundChain(chain, decoder, findings);
  }
  report(items, findings);
}
