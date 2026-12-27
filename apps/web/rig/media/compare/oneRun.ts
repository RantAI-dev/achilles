/** What the comparison needs from one run of one stack. The rest of this folder knows only this. */
import type { Reason, UncheckedLoss } from '../metrics/validity.ts';
import type { Metric } from '../metrics/verdict.ts';
import type { BrowserKind, ServerRecipe } from '../types.ts';
import type { Stranger } from '../run/result.ts';
import type { AllocatorStep } from './allocatorSteps.ts';
import type { LineReaction } from './lineReaction.ts';
import type { HeardSound } from './pausedSound.ts';
import type { TimelinePart } from './timeline.ts';

export interface RunRequest {
  recipe: ServerRecipe;
  browser: BrowserKind;
  timeline: readonly TimelinePart[];
  /** Cores of the whole stack, as docker writes them. */
  cores: string;
  /** How many of them belong to the server alone. */
  serverCores: number;
  /** Folder for everything this run leaves behind. */
  out: string;
  /** Call when everyone has joined: it resolves when both stacks of the pair are there. */
  ready(): Promise<void>;
}

/** One number of one watched track in one part of the timeline. */
export interface Measured {
  /** `label` of the timeline part. */
  label: string;
  /** Who watched whom, and what. */
  who: string;
  metric: Metric;
  /** The viewer or the sender is the shaped person. */
  slowLink?: boolean;
  /** Null: the server gave nothing ("never"). Absent: the instrument gave nothing. */
  value?: number | null;
}

export interface ContainerUse {
  cpuSeconds: number;
  throttledShare: number;
}

/** What a server made of its part, which is the CPUs it was given. */
export interface ServerUse extends ContainerUse {
  /** Length of the run. */
  seconds: number;
  /** Share of its part, over the whole run. */
  share: number;
  /** The part of the timeline in which it used the largest share. */
  busiest: { label: string; share: number };
}

export interface RunResult {
  valid: boolean;
  /** Why the run does not count. */
  reasons: Reason[];
  values: Measured[];
  people: number;
  /** Picture size as published, for example `640x360`. */
  size: string;
  containers: Record<string, ContainerUse>;
  /** The server container; null or absent when not read. */
  server?: ServerUse | null;
  /** People who were seen or heard on a track that is not theirs, also in a run that is void. */
  strangers: Stranger[];
  versions: { server: string | null; browser: string | null; client: string | null };
  /** What the server's log says about its allocator in the `jitter` steps; empty when it says nothing. */
  allocator?: AllocatorStep[];
  /** Whether the server reacted on the rate steps, from the shaped viewer's inbound camera stats. */
  reaction?: LineReaction[];
  /** What was taken out of the sound of every track, in every part that was reached. */
  sound?: HeardSound[];
  /** Where too few packets came to check the loss, with the `label` of the timeline part. */
  lossNotChecked?: (Omit<UncheckedLoss, 'step'> & { label: string })[];
  /** What ended the run early. */
  failed: string | null;
  /** Whether the server ever answered. */
  serverStarted: boolean;
  /** Lip sync offset of the browser without a server; null when not measured. */
  loopbackMs: number | null;
}

/** Rejects only when the run could not be made. What the server did wrong is a value. */
export type RunOne = (request: RunRequest) => Promise<RunResult>;
