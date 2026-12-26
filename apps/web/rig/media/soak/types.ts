/** Shared records for long-running soak runs (`soak/`). */

export interface SoakConfig {
  recipeName: string;
  serverMemory: string;
  durationMs: number;
  rehearsal: boolean;
  seed: number;
  startedAt: number;
  /** The `mrig-…` name of the run. A folder without it is an older one and is judged as it was then. */
  runId?: string;
  restEveryMs: number;
  restSettleMs: number;
  overloadOnMs: number;
  overloadOffMs: number;
  officeEveryMs: number;
  officeSize: number;
  officeReturnWaitMs: number;
  reloadEveryMs: number;
  reloadWindowMs: number;
  drainMs: number;
  keepFreeGb: number;
  /** The limit of the browser container. */
  browserMemory?: string;
  /** How long the join token of a person of the calm room lasts. */
  calmTokenSeconds?: number;
  /** A rehearsal long enough to load a page again after 23 minutes. A folder without it had no such plan. */
  latePage?: boolean;
  cores?: string;
  sampleEveryMs: number;
  calmPeople: string[];
  browser: 'chrome' | 'firefox';
}

export type ActKind =
  | 'start'
  | 'end'
  | 'stop-reason'
  | 'overload-start'
  | 'overload-stop'
  | 'churn-start'
  | 'churn-leave'
  | 'churn-kill'
  | 'churn-cut'
  | 'churn-return'
  | 'churn-failed'
  | 'office-start'
  | 'office-cut'
  | 'office-return'
  | 'office-end'
  | 'office-failed'
  | 'rest-start'
  | 'rest-measure'
  | 'rest-end'
  | 'calm-reload-start'
  | 'calm-reload-end'
  | 'calm-reload-failed'
  | 'calm-leave'
  | 'drain-start'
  | 'drain-end'
  | 'calm-error'
  | 'clock-step'
  | 'client-log-lost'
  | 'rig-fault';

export interface Act {
  t: number;
  kind: ActKind;
  room?: string;
  group?: string;
  people?: number;
  who?: string;
  detail?: Record<string, unknown>;
}

export interface ListedRoom {
  name: string;
  people: number;
}

export interface ServerSample {
  memoryBytes: number | null;
  fileCacheBytes: number | null;
  workingSetBytes: number | null;
  cpuMs: number | null;
  openFiles: number | null;
  threads: number | null;
  pid: number | null;
  restarts: number | null;
  running: boolean | null;
  panicLines: number | null;
  /** Up to when, on the run's clock, the log was read for panic lines. A failed read leaves it where it was. */
  panicsReadTo?: number;
  firstPanicAt?: number;
  firstPanicText?: string;
}

export interface Sample {
  t: number;
  /** Wall time minus the run's clock at `t`. A small drift shows in this and in no `clock-step`. */
  wallOffsetMs?: number;
  phase: {
    overloadOn: boolean;
    resting: boolean;
    calmReloading: string | null;
    officeCut: string | null;
  };
  load1: number;
  freeMemoryMb: number;
  freeDiskGb: number;
  dockerFreeDiskGb: number | null;
  totalContainerMemoryMb: number | null;
  totalContainerCpuMs: number | null;
  browserThrottledShare: number | null;
  /** Working set of the browser container. */
  browserMemoryBytes?: number | null;
  /** Working set and cumulative CPU time of the connection recorder container. */
  endsMemoryBytes?: number | null;
  endsCpuMs?: number | null;
  serverThrottledShare: number | null;
  throttledByContainer: Record<string, number>;
  server: ServerSample;
  apiFrom?: number;
  apiTo?: number;
  apiRooms: ListedRoom[] | null;
  apiError?: string;
  expectedRooms: string[];
  expectedPeopleByRoom: Record<string, number>;
  joinsSinceStart: number;
  returnsSinceStart: number;
  calm: {
    disconnects: number | null;
    reconnects: number | null;
    /** Of those, what somebody said who was not reloading then. Absent in folders that do not tell. */
    strayDisconnects?: number;
    strayReconnects?: number;
    reloadActive: boolean;
  };
}

export interface CalmWayMetric {
  viewer: string;
  from: string;
  frozenMs: number | null;
  picturesPerSecond: number;
  soundGoneMs: number | null;
  soundReason: string | null;
  /** The part of the minute the sound was judged in; the whole minute when absent. */
  soundJudgedMs?: number;
}

export type OverloadWindowState = 'on' | 'off' | 'mixed';

export interface CalmMinute {
  start: number;
  end: number;
  overloadOn: boolean;
  overloadState?: OverloadWindowState;
  resting?: boolean;
  reloading: boolean;
  browserThrottledShare?: number | null;
  voided?: boolean;
  voidReason?: string;
  frozenMs: number | null;
  soundGoneMs: number | null;
  ways?: CalmWayMetric[];
  disconnects: number | null;
  reconnects: number | null;
  /** Of those, what somebody said who was not reloading then. Absent in folders that do not tell. */
  strayDisconnects?: number;
  strayReconnects?: number;
}

export type RowOutcome = 'holds' | 'fails' | 'can-not-tell';

export interface JudgeRow {
  name: string;
  outcome: RowOutcome;
  detail: string;
  firstFailureAt?: number;
}

export interface SampleGap {
  from: number;
  to: number;
  ms: number;
}

export interface EndsCost {
  highestMb: number;
  meanCpuCores: number | null;
}

export type EndedRoomKind = 'calm' | 'office' | 'overload' | 'churn';

export interface EndedRoomCounts {
  byClient: number;
  afterLeave: number;
  stayed: number;
  stayedByCode: Record<string, number>;
  afterSilence: number;
  unknown: number;
  notSeen: number;
  open: number;
}

export interface EndedSummary {
  byKind: Record<EndedRoomKind, EndedRoomCounts>;
  missedCount: number;
  missedPackets: number;
}

export interface SoakNeeds {
  peakContainerMemoryMb: number | null;
  diskWrittenPerHourMb: number | null;
  peakCpuCores: number | null;
  browserMemory?: { firstMb: number; highestMb: number; lastMb: number; limit: string } | null;
  endsCost?: EndsCost | null;
}

export interface CalmComparison {
  onMedianFrozenMs: number | null;
  offMedianFrozenMs: number | null;
  onMedianSoundGoneMs: number | null;
  offMedianSoundGoneMs: number | null;
  onMinutes: number;
  offMinutes: number;
}

export interface RestReading {
  t: number;
  memoryBytes: number | null;
  openFiles: number | null;
  threads: number | null;
  joinsSinceStart: number;
  returnsSinceStart: number;
}

export interface DrainReading {
  start: RestReading | null;
  end: RestReading | null;
}

export interface NdjsonIssue {
  file: string;
  unreadable: number;
  onlyLast: boolean;
}

export interface LkExit {
  t: number;
  part: string;
  room?: string;
  line: string;
}

/** The silent shares of one way over every minute that could be read. */
export interface WaySound {
  way: string;
  medianShare: number;
  highestShare: number;
  badMinutes: number;
  firstBadAt?: number;
}

export interface SoakReport {
  pass: boolean;
  headline: string;
  exitCode: number;
  recipeName: string;
  rehearsal: boolean;
  seed: number;
  durationMs: number;
  actualMs: number;
  stopReason?: string;
  rows: JudgeRow[];
  rests: RestReading[];
  memoryPerJoinBytes: number | null;
  drain: DrainReading;
  gaps: SampleGap[];
  apiGaps: SampleGap[];
  unreadableFiles?: NdjsonIssue[];
  lkExits?: LkExit[];
  needs: SoakNeeds;
  calmSummary: CalmComparison;
  soundByWay?: WaySound[];
  endedSummary?: EndedSummary;
  /** A page was loaded again after `LATE_PAGE_MS`, as the acts tell it. */
  latePageTried?: boolean;
}

export interface Span {
  start: number;
  end: number;
}

export type ExitMode = 'leave' | 'kill' | 'cut';

export interface PlannedChurn {
  group: string;
  room: string;
  startMs: number;
  endMs: number;
  mode: ExitMode;
  returns: boolean;
  returnAfterMs: number;
  videoPubs: number;
  audioPubs: number;
  subs: number;
}

export interface PlannedOffice {
  hour: number;
  room: string;
  joinMs: number;
  cutMs: number;
  returns: boolean;
  returnAfterMs: number;
  endMs: number;
  size: number;
}

export interface PlannedReload {
  who: string;
  /** Loses the signalling and comes back into the same session, without a new page or a new join. */
  comesBack?: true;
  /** How far a reload that was placed away from changes of load is from the nearest one. */
  distanceMs?: number;
  startMs: number;
  endMs: number;
}

export interface SoakPlan {
  rests: Span[];
  overloads: Span[];
  reloads: PlannedReload[];
  offices: PlannedOffice[];
  churns: PlannedChurn[];
}
