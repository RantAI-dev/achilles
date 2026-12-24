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
  private readonly said = new Set<string>();
  /** Pictures from a loss mark to the next keyframe, per object. Searched, but they prove nothing. */
  readonly behindLoss = new Map<string, number>();
  /** The caller asked for no judgement of the times of the logs. */
  timesNotJudged = false;
  /** Lines of the list that are too short for a search of raw bytes. */
  short: number[] = [];

  hit(object: string, what: Hit['what'], detail: string, at: { us?: number; second?: number; may?: boolean } = {}): void {
    this.hits.push({ object, what, detail, us: at.us ?? null, second: at.second ?? null, may: at.may ?? false });
  }

  problem(object: string, why: string): void {
    // A track that is decoded in two orders says the same thing twice.
    if (this.said.has(`${object}  ${why}`)) return;
    this.said.add(`${object}  ${why}`);
    this.problems.push({ object, why });
  }
}
