/** What the scan needs of a decoder. `media.ts` is the real one; unit tests make pictures up. */
import type { Picture } from './find';
import type { Refused } from './keyframes';
import type { Packet } from './packets';

/** Sample rate of all decoded sound. */
export const RATE = 16_000;

export interface Video<T> {
  /** What `look` made of each decoded frame, by frame number. A frame not in here did not decode. */
  seen: Map<number, T>;
  errors: string[];
  /** Why the run as a whole can not be trusted: it was stopped, or gave up on its own. */
  broken: string | null;
}

export interface Sound {
  channels: Float32Array[];
  /** Numbers of the packets that decoded, in order. */
  packets: number[];
  errors: string[];
  broken: string | null;
}

export interface FileMedia {
  /** Seconds of each picture that holds the mark, and how many pictures were decoded. */
  marked: number[];
  pictures: number;
  /** Sound of every audio stream and channel, and the second of the file each sample lies at. */
  sounds: { samples: Float32Array; secondOf: (sample: number) => number }[];
  /** Streams that exist but gave nothing. */
  empty: string[];
  errors: string[];
  /** Every packet the file's own index names, or null when they were not read. */
  packets: Packet[] | null;
}

export interface Decoder {
  /** Why this decoder can not tell a cut keyframe from a whole one, or null when it can. */
  lacks(): Promise<string | null>;
  /** The keyframes that are not whole; not `complete` when it stopped before the last. */
  keyframes(keyframes: Uint8Array[]): Promise<{ refused: Refused[]; complete: boolean }>;
  video<T>(frames: Uint8Array[], width: number, height: number, look: (picture: Picture) => T): Promise<Video<T>>;
  sound(packets: Uint8Array[]): Promise<Sound>;
  file(path: string, format: 'mp4' | 'webm', marked: (picture: Picture) => boolean): Promise<FileMedia>;
}
