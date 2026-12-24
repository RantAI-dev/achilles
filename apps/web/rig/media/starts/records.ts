/** What a session of repeated starts leaves behind, before anything is judged. Times are `Date.now()` of the host. */
import type { StepMark, StepName } from '../types.ts';

export type What = 'share' | 'join';

/** One start: from the command that began it to the end of the watching. */
export interface Start {
  no: number;
  asked: number;
  end: number;
  /** Load average over one minute when it began. */
  load: number;
  /** Share of throttled periods of each browser while it lasted, by its person. */
  throttled: Record<string, number>;
  /** A command that did not work, for example a join or a publish. It is a result and voids nothing. */
  failed?: string;
  /** Join only: packets the shaped link dropped during it. Absent on a clean link. */
  dropped?: { up: number; down: number };
}

export interface Driven {
  what: What;
  shape: StepName;
  wanted: number;
  /** The whole time the link had the shape, with the counters. Null when the session ended early. */
  mark: StepMark | null;
  starts: Start[];
}
