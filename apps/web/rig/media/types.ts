/**
 * The records every part of the media rig shares. The page writes them, the driver stores them one
 * per line in `events.ndjson`, and the metrics read nothing else. All times named `t` are
 * milliseconds of `Date.now()`: the containers of one machine share that clock.
 */

/** Number of a person, 0 to 31. It is drawn in the picture strip and decides where the melody starts. */
export type PersonNo = number;
export type Source = 'camera' | 'microphone' | 'screen_share' | 'screen_share_audio';
export type BrowserKind = 'chrome' | 'firefox';

/** Which picture, whose track (by signalling) and who watches it. */
interface Watch {
  t: number;
  viewer: string;
  from: string;
  source: Source;
}

/** One picture shown to the viewer. `t` is its presentation time. */
export interface PictureEvent extends Watch {
  k: 'picture';
  /** Time drawn in the strip, null when the check sum is wrong. */
  stamp: number | null;
  /** Person drawn in the strip, null when the check sum is wrong. */
  saw: PersonNo | null;
  width: number;
  height: number;
  /** Pictures the browser has shown in this element so far. A step of 2 is one it did not tell the page about. */
  presented?: number;
  /** On a shared screen: what is left of its patch of fine stripes, 0 to 1. */
  contrast?: number;
}

/** What the viewer heard, one entry per `hop` ms from `t` on: a melody symbol, or -1 for none. */
export interface ToneEvent extends Watch {
  k: 'tone';
  hop: number;
  symbols: number[];
}

/** A sender drew a picture. */
export interface PaintedEvent {
  k: 'painted';
  t: number;
  who: string;
  source: Source;
  stamp: number;
}

/**
 * A sender started its melody: symbol 0 of the person leaves the audio clock at `ctx` seconds, which
 * may be negative. `person` is the number that is played: a shared screen has one of its own.
 */
export interface MelodyStartEvent {
  k: 'melody-start';
  t: number;
  who: string;
  source: Source;
  person: PersonNo;
  ctx: number;
}

/** Once a second in every page: audio clock (seconds) against `t`, for the output heard at `t`. */
export interface ClockEvent {
  k: 'clock';
  t: number;
  who: string;
  ctx: number;
}

/** One inbound or outbound media row of `getStats`, once a second. A field the browser lacks is absent. */
export interface StatsEvent {
  k: 'stats';
  t: number;
  who: string;
  /** The sender of the track. Equal to `who` for an outbound row. */
  from: string;
  source: Source;
  dir: 'in' | 'out';
  rid?: string;
  codec?: string;
  bytes?: number;
  packets?: number;
  packetsLost?: number;
  framesDecoded?: number;
  framesSent?: number;
  frameHeight?: number;
  totalFreezesDuration?: number;
  concealedSamples?: number;
  silentConcealedSamples?: number;
  totalSamplesReceived?: number;
  /** Samples the browser added to play sound slower, and took away to play it faster. */
  insertedSamplesForDeceleration?: number;
  removedSamplesForAcceleration?: number;
  qualityLimitationReason?: string;
}

/** The size the client asks the server for, once a second per watched video. */
export interface AskedEvent extends Watch {
  k: 'asked';
  width: number;
  height: number;
  visible: boolean;
}

/** Anything the client library or the page reports: connected, reconnecting, muted, data, error. */
export interface StateEvent {
  k: 'state';
  t: number;
  who: string;
  name: string;
  detail?: Record<string, unknown>;
}

/** The main thread of a page or of the driver was blocked for `ms`. */
export interface StallEvent {
  k: 'stall';
  t: number;
  who: string;
  ms: number;
}

export type RigEvent =
  | PictureEvent
  | ToneEvent
  | PaintedEvent
  | MelodyStartEvent
  | ClockEvent
  | StatsEvent
  | AskedEvent
  | StateEvent
  | StallEvent;

export type StepName = 'clean' | 'rate400' | 'rate600' | 'loss10' | 'jitter' | 'bunched' | 'cut' | 'tcponly' | ProbeShape;
/** Shapes of the repeated starts (`starts/`). The comparison neither drives nor judges them. */
export type ProbeShape = 'jitter40' | 'bunched40';

/** One step of the timeline as it really happened, for the shaped person. */
export interface StepMark {
  step: StepName;
  start: number;
  end: number;
  /** Counters of the shaped class after the step, per direction. Absent on a clean step. */
  shaped?: { up: TcCounters; down: TcCounters };
}

export interface TcCounters {
  sentPackets: number;
  sentBytes: number;
  droppedPackets: number;
  /** Packets of the shaped person that went around the filter. Anything above 0 voids the run. */
  bypassedPackets: number;
}

/** A server under test. The rig starts it and never builds it. */
export interface ServerRecipe {
  name: string;
  image: string;
  /** Host path of a binary mounted read only at `/server`, for a server without an image of its own. */
  binary?: string;
  /** Command after the image. `{config}` is replaced by the path of the written config file. */
  command: string[];
  /** Config text. `{ip}`, `{key}` and `{secret}` are replaced. */
  config: string;
  env?: Record<string, string>;
  seccomp?: string;
  ulimits?: string[];
  user?: string;
  memory: string;
}
