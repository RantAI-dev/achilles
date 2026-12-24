/** What a scan has collected so far. */

export interface ObjectResult {
  name: string;
  size: number;
  kind: 'log' | 'mp4' | 'webm' | 'unknown';
  /** Logs only: whether the database row is there, or whether no rows were given. */
  row: 'row' | 'no row' | 'rows not given' | '';
  checked: string[];
  pictures: number;
  sounds: number;
}

/** A sign that somebody who must not be there is there. */
export interface Hit {
  object: string;
  what: 'magenta' | 'tone' | 'text' | 'time';
  /** Microseconds of the log clock, seconds of a finished file, or nothing. */
  us: number | null;
  second: number | null;
  detail: string;
  /** A mark of a person who may send it at that time: it counts as found, not against the bucket. */
  may: boolean;
}

export interface Problem {
  object: string;
  why: string;
}

export class Findings {
  readonly objects: ObjectResult[] = [];
  readonly hits: Hit[] = [];
  /** Each of these alone forbids a clean result. */
  readonly problems: Problem[] = [];
  /** Frames after a marked loss that did not decode, per object. */
  readonly excused = new Map<string, number>();
  /** Everything the decoder of the logs said, once per object, also about excused frames. */
  readonly decoderErrors = new Set<string>();

  decoderError(object: string, why: string): void {
    this.decoderErrors.add(`${object}  ${why}`);
  }

  hit(object: string, what: Hit['what'], detail: string, at: { us?: number; second?: number; may?: boolean } = {}): void {
    this.hits.push({ object, what, detail, us: at.us ?? null, second: at.second ?? null, may: at.may ?? false });
  }

  problem(object: string, why: string): void {
    this.problems.push({ object, why });
  }
}
