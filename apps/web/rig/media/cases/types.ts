import type { Source, StepMark, RigEvent } from '../types.ts';
import type { Stack } from '../stack/stack.ts';
import type { Name } from './cast.ts';
import type { Host } from './host.ts';
import type { Wired } from './wired.ts';

/** What a check may look at. */
export interface Seen {
  /** Everything of this case up to `by`. */
  events: readonly RigEvent[];
  /** The step that was made last: when it began and when it was done. */
  start: number;
  end: number;
  by: number;
}

/** What is wrong, in words. Empty when the check holds. */
export type Look = (seen: Seen) => string[];

/** What a case works with. Every deadline counts from the moment the last step was done. */
export interface Stage {
  room: string;
  tell: Stack['tell'];
  join: Stack['join'];
  /** Starts a step for ana. One that is still going on when the case is over is ended then. */
  begin: Stack['begin'];
  hold: Stack['hold'];
  cpu: Stack['cpu'];
  pageOf: Stack['pageOf'];
  host: Host;
  /** People without a browser. They leave by themselves when the case is over. */
  wired: Wired;
  /** Current clock time of the stage (real time on a stack, simulated in unit tests). */
  now(): number;
  /** Something a reader of the result has to know, printed behind the case. */
  note(text: string): void;
  /** Does something. A step that shapes the network answers with its mark, whose end is then what counts. */
  step(name: string, action: () => Promise<StepMark | void>): Promise<void>;
  /** People join the room of the case and send. */
  enter(people: readonly Name[], sources?: readonly Source[], room?: string): Promise<void>;
  /** Waits until the check holds. `who` is the person whose events are printed when it does not. */
  until(check: string, who: Name, ms: number, look: Look): Promise<void>;
  /** The check has to hold all the time, for this long. */
  stays(check: string, who: Name, ms: number, look: Look): Promise<void>;
  /** Like `stays`, but counted from now and not from the end of the step: for what came late and must not be taken back. */
  lasts(check: string, who: Name, ms: number, look: Look): Promise<void>;
  /** Asks a page or the server again and again until the answer is right. */
  asks(check: string, who: Name, ms: number, ask: () => Promise<string[]>): Promise<void>;
  /** Waits inside a step until something was reported. Missing it is no failure of the case. */
  waitFor(ms: number, happened: (seen: Seen) => boolean): Promise<boolean>;
}

/** One way to break a case. It has to make the named check fail, and no other. */
export interface Broken {
  what: string;
  fails: string;
  /** This step is left out, or `instead` is done in its place. */
  step?: string;
  instead?: (stage: Stage) => Promise<void>;
  /** Changes what the case gets to see. Null drops the event. */
  event?: (event: RigEvent) => RigEvent | null;
}

/** A stack that differs from the one the other cases share. */
export interface Setup {
  /** Why, in a few words. Printed by `--list`. */
  why: string;
  /** Another recipe of the same server, in the file next to it: `livekit.json` and `livekit.vp8-only.json`. */
  recipe?: 'vp8-only';
  /** Who shares a browser. */
  browsers?: readonly (readonly Name[])[];
}

export interface Case {
  name: string;
  /** What has to be true, in one sentence. */
  says: string;
  /** Who has a browser. A case in which nobody has one starts none. */
  people: readonly Name[];
  /** About how long it takes. The groups are made from it. */
  seconds: number;
  /** Absent for a case that shares its stack with all the others like it. */
  setup?: Setup;
  broken: Broken;
  run(stage: Stage): Promise<void>;
}

export interface StepRecord {
  name: string;
  start: number;
  end: number;
  mark?: StepMark;
}

export interface Failure {
  step: string;
  check: string;
  who: string;
  /** Null for a command that failed. */
  withinMs: number | null;
  came: string[];
  /** When it was given up, since the start of the step. */
  afterMs: number;
  /** The last events of `who`, the time since the start of the step in front. */
  last: string[];
}

export interface CaseResult {
  name: string;
  /** `not-tested` is never a pass: the case could not make the situation it is about. */
  result: 'pass' | 'fail' | 'not-tested';
  /** The way it was broken on purpose. `pass` then means that the named check failed. */
  broken?: string;
  reason?: string;
  seconds: number;
  load: number;
  steps: StepRecord[];
  notes: string[];
  failure?: Failure;
}

/** The situation did not come about, through no fault of the server. */
export class NotTested extends Error {}
