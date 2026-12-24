/** What a finished file stores, packet by packet, held against what came out of the decoder. */

export interface Packet {
  stream: number;
  /** Seconds, or null when the packet names no time. */
  pts: number | null;
  /** Seconds, 0 when unknown. */
  duration: number;
  size: number;
  /** Offset in the file, -1 when unknown. */
  pos: number;
  /** A picture that needs no earlier one. */
  key: boolean;
}

export interface AudioFrame {
  pts: number;
  samples: number;
  rate: number;
}

/** The lines of `ffprobe -show_packets -of compact=p=0`. */
export function parsePackets(text: string): Packet[] {
  return text.split('\n').flatMap((line) => {
    if (!line.startsWith('stream_index=')) return [];
    const fields = new Map(line.split('|').map((pair) => pair.split('=') as [string, string]));
    const read = (key: string): number | null => {
      const value = Number(fields.get(key) ?? NaN);
      return Number.isFinite(value) ? value : null;
    };
    return [{ stream: read('stream_index') ?? -1, pts: read('pts_time'), duration: read('duration_time') ?? 0, size: read('size') ?? 0, pos: read('pos') ?? -1, key: fields.get('flags')?.startsWith('K') ?? false }];
  });
}

/** How long the file runs: the larger of what its times span and what one stream's durations add up to. */
export function seconds(packets: Packet[]): number {
  let first = Infinity;
  let last = -Infinity;
  const total = new Map<number, number>();
  for (const { stream, pts, duration } of packets) {
    total.set(stream, (total.get(stream) ?? 0) + duration);
    if (pts === null) continue;
    first = Math.min(first, pts);
    last = Math.max(last, pts + duration);
  }
  let longest = last > first ? last - first : 0;
  for (const sum of total.values()) longest = Math.max(longest, sum);
  return longest;
}

/** What builds on a picture that is not stored can hold anything, and no decoder shows it truly. */
export function startLoss(what: string, packets: Packet[]): string[] {
  return packets[0] && !packets[0].key ? [`${what}: does not start with a keyframe, its first pictures can not be judged`] : [];
}

export function pictureLoss(what: string, stored: number, decoded: number): string[] {
  return stored === decoded ? [] : [`${what}: ${stored} packets stored, ${decoded} pictures decoded`];
}

/** Each packet gives one frame of sound, and no frame holds less than its packet says. */
export function soundLoss(what: string, packets: Packet[], frames: AudioFrame[]): string[] {
  if (packets.length !== frames.length) return [`${what}: ${packets.length} packets stored, ${frames.length} sound frames decoded`];
  let longest = 0;
  let decoded = 0;
  for (const { samples, rate } of frames) {
    longest = Math.max(longest, samples / rate);
    decoded += samples / rate;
  }
  // A duration longer than any frame is a gap in time, not sound that went missing.
  const stored = packets.reduce((sum, p) => sum + Math.min(p.duration, longest), 0);
  // The durations are printed to a microsecond.
  return decoded < stored - 0.001 - 2e-6 * packets.length ? [`${what}: less sound decoded than the packets hold`] : [];
}

/** The frames of an `ashowinfo` log. A time that is not a number stays one. */
export function soundFrames(log: string): AudioFrame[] {
  const found = log.matchAll(/Parsed_ashowinfo[^\n]*? n: *\d+ [^\n]*?pts_time: *(\S+) [^\n]*?rate: *(\d+) [^\n]*?nb_samples: *(\d+)/g);
  return [...found].map((m) => ({ pts: Number(m[1]), rate: Number(m[2]), samples: Number(m[3]) }));
}

/**
 * The second of the file at which a sample of the joined sound at `outRate` lies. It is taken from
 * the frame that holds it: counting samples drifts as soon as the file has a gap or an overlap.
 */
export function clockOf(frames: AudioFrame[], outRate: number): (sample: number) => number {
  const starts: number[] = [];
  let at = 0;
  for (const { samples, rate } of frames) {
    starts.push(at);
    at += samples / rate;
  }
  return (sample) => {
    const second = sample / outRate;
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= second + 1e-9) low = middle;
      else high = middle - 1;
    }
    return (frames[low]?.pts ?? 0) + second - (starts[low] ?? 0);
  };
}
