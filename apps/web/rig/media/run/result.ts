/** What goes into one run and what comes out of it, as data. */
import type { FilledIn, SoundGone } from '../metrics/sound.ts';
import type { LipSync } from '../metrics/lipsync.ts';
import type { PictureMetrics } from '../metrics/pictures.ts';
import type { Validity } from '../metrics/validity.ts';
import type { Recovery } from '../metrics/watch.ts';
import type { Intrusion, Reading } from '../metrics/wrongPerson.ts';
import type { CpuUse } from '../stack/stack.ts';
import type { BrowserKind, ServerRecipe, StepMark, StepName } from '../types.ts';
import type { PictureSize } from '../driver/protocol.ts';

export interface PlannedStep {
  step: StepName;
  seconds: number;
}

export interface RunOptions {
  recipe: ServerRecipe;
  browser: BrowserKind;
  steps: readonly PlannedStep[];
  /** Folder for everything the run leaves behind. It must not hold a run yet. */
  out: string;
  /** Cores for the whole stack, as docker writes them: `0-3`. */
  cores?: string;
  /** How many of them belong to the server alone, one when absent. */
  serverCores?: number;
  /** `small` when absent. */
  size?: PictureSize;
  /** Lip sync offset of this browser from an earlier run. When absent it is measured before the join, which takes 25 s. */
  loopback?: Loopback;
  /**
   * Awaited when everyone sees and hears everyone, right before the first step. Two runs that wait for
   * each other here go through the steps at the same moment.
   */
  ready?: () => Promise<void>;
  /** Called with a line of text when something happens. */
  say?: (line: string) => void;
}

/** What the browser and the instrument alone make of the lip sync, measured without a server. */
export interface Loopback {
  browser: BrowserKind;
  /** Null when the clock or the page gave no value. */
  medianMs: number | null;
  worstMs: number | null;
  load: number;
}

/** What one person saw and heard of another in one step. */
export interface WatchedStep {
  viewer: string;
  from: string;
  picture: PictureMetrics;
  /** Growth of `totalFreezesDuration`, the second source next to `picture.frozenMs`. Null without rows. */
  browserFrozenMs: number | null;
  /** Null when the sender's melody is unknown. */
  sound: SoundGone | null;
  filledIn: FilledIn;
  /** As measured. The offset of the loopback is not subtracted. */
  lipSync: LipSync;
  /** Measured in the clean step after this one. Null on a clean step and when no clean step follows. */
  back: {
    toTop: Recovery;
    toPicture: Recovery;
    toSound: Recovery | null;
    /** Lip sync from when the top layer is back, after a slow step only. */
    lipSync: LipSync | null;
  } | null;
  /** Pictures and sound of a person that does not belong to the track. Null when the sender is unknown. */
  wrongPictures: Intrusion[] | null;
  wrongMelody: Intrusion[] | null;
  /** The largest height the client asked the server for in this step, null when it asked for none. */
  askedHeight: number | null;
}

/** CPU use of the server between two moments that are `ms` apart. */
export interface TimedCpuUse extends CpuUse {
  ms: number;
}

/** Another person than the track says, on one track of the run. */
export interface Stranger extends Reading {
  viewer: string;
  from: string;
  what: 'picture' | 'sound';
}

export interface StepResult {
  mark: StepMark;
  /** Load average over one minute at the end of the step. */
  load: number;
  freeMemoryMb: number;
  /** From the end of the step before to the end of this one, null when not read. */
  serverCpu: TimedCpuUse | null;
  /** The shaped person as the viewer comes first. */
  watched: WatchedStep[];
}

export interface RunResult {
  /** Folder with `events.ndjson`, `result.json`, `table.txt` and the logs. */
  out: string;
  recipe: string;
  browser: BrowserKind;
  size: PictureSize;
  people: string[];
  shaped: string;
  versions: { server: string | null; browser: string | null; client: string | null };
  /** What ended the run early. Whether that voids it is said by `validity`: a join that fails is a result. */
  failed: string | null;
  /** Whether the server ever answered. */
  serverStarted: boolean;
  validity: Validity;
  /** The steps that were finished. */
  steps: StepResult[];
  /** Over the whole run, in order of time. */
  strangers: Stranger[];
  loopback: Loopback | null;
  /** CPU use of each browser from the first step to the end of the last one, by its person. */
  cpu: Record<string, CpuUse>;
  /** The same of the server container, null when not read. */
  serverCpu: TimedCpuUse | null;
  /** CPUs the server could use. */
  serverCpus: number;
}
