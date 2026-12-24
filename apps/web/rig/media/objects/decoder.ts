/** What the scan needs of a decoder. `media.ts` is the real one; unit tests make pictures up. */
import type { Picture } from './find';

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
  /** Sound of every audio stream and channel, with the second it starts at. */
  sounds: { start: number; samples: Float32Array }[];
  /** Streams that exist but gave nothing. */
  empty: string[];
  errors: string[];
}

export interface Decoder {
  video<T>(frames: Uint8Array[], width: number, height: number, look: (picture: Picture) => T): Promise<Video<T>>;
  sound(packets: Uint8Array[]): Promise<Sound>;
  file(path: string, format: 'mp4' | 'webm', marked: (picture: Picture) => boolean): Promise<FileMedia>;
}
