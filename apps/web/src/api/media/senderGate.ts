/**
 * One gate in front of everything this person's senders carry. While it is closed every sender is empty, whatever the
 * client puts on it: another device, a new capture, a processed picture, or a track that starts again by itself. What
 * the client wanted last goes on when the gate opens.
 *
 * The client reports each sender as soon as it has made it, also on a new connection, and gives it every track through
 * `replaceTrack`. So the gate wraps that call on the sender itself, once for each sender: the browser can give a sender
 * that is free to another track. The gate has to be made before anything else listens for new senders
 * (publishOrder.ts), so that what they put on a sender comes through here too.
 *
 * The browser makes the changes of a sender one after the other, however late. So an empty sender is asked for at once,
 * and a track only when no change is under way: a track that waits in the browser would still go out after the gate has
 * closed again.
 *
 * A device that is turned off gets no track back on its sender, whether the gate is open or not, until it is turned on.
 * To empty a sender can take the browser a while, and it can refuse. So a device that has to stop at once is silenced in
 * the same step as well: its tracks are disabled, and enabled again when it is turned on. A share ends instead. The next
 * one is another choice of the person, so nothing of the last one comes back.
 *
 * The browser can refuse to put a track on a sender, and the client counts the track as sending all the same. So after
 * the gate has opened the senders themselves say which track is missing. It can also take long to answer, or never do it.
 * While its device is being turned on the client's call fails then after a while, and the sender is given up: its track
 * counts as missing whatever it carries, and whoever turned the device on takes it back. Any other change of the client
 * ends when the browser has made it.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */
import { settledWithin } from './settledWithin';

interface Sender {
  track: unknown;
  transport?: { state?: string } | null;
  replaceTrack(track: unknown): Promise<void>;
}

interface SendingTrack {
  source?: string;
  isMuted?: boolean;
  sender?: unknown;
  mediaStreamTrack?: unknown;
  on?(event: 'unmuted', listener: () => void): unknown;
}

/** What the browser captures. Disabled it is silent or black, whatever carries it. */
interface Medium {
  enabled?: boolean;
  readyState?: string;
  stop?(): void;
}

interface GatedRoom {
  localParticipant: {
    on?(event: 'localSenderCreated', listener: (sender: Sender, track: SendingTrack) => void): unknown;
  };
}

interface GatedSender {
  sender: Sender;
  /** The track that uses the sender now. */
  owner: SendingTrack;
  /** What the client put on the sender last. */
  wanted: unknown;
  /** The last track that the browser was asked for. It can be on its way still. */
  asked: unknown;
  /** The sender's own call. */
  put(track: unknown): Promise<void>;
  /** The last change that the browser was asked for, until it has ended. Never rejects. */
  underWay: Promise<void> | null;
  /** The wait of a track for that change. */
  waiting: Promise<void> | null;
  /** It did not answer in time while its device was being turned on. What it carries later no longer counts. */
  isGivenUp: boolean;
}

/** A track that its sender does not carry, and what the client had put there last. */
interface MissingTrack {
  track: SendingTrack;
  wanted: { stop?(): void };
}

/** The client's names of everything that a person can send. */
const SHARE = ['screen_share', 'screen_share_audio'];
const SOURCES = ['microphone', 'camera', ...SHARE];

/** Longest wait for the browser to change what a sender carries. */
const CHANGE_CAP_MS = 2000;

export type SenderGate = ReturnType<typeof createSenderGate>;

/** `isOff` tells whether the device of a source is turned off, and `isTurningOn` whether that is under way right now. */
export function createSenderGate(
  room: object, isOff: (source: string | undefined) => boolean = () => false, isTurningOn: (source: string | undefined) => boolean = () => false
) {
  const known = new WeakMap<Sender, GatedSender>();
  const inUse = new Set<GatedSender>();
  const stopped = new Set<string>();
  /** What was disabled here, and the track of the client that it belongs to. */
  const silenced = new Map<Medium, SendingTrack>();
  let isClosed = false;

  const isShare = ({ source }: SendingTrack): boolean => SHARE.includes(source ?? '');
  const isStopped = (source: string | undefined): boolean => source !== undefined && stopped.has(source);
  /** Only what is enabled: the client itself disables a track that it mutes. */
  const silence = (gated: GatedSender): void => {
    const { sender, owner, wanted, asked } = gated;
    const endsNow = isShare(owner);
    if (endsNow) gated.wanted = null;
    // A share that is paused is on no sender.
    for (const medium of [sender.track, wanted, asked, endsNow && owner.mediaStreamTrack] as (Medium | null | false | undefined)[]) {
      if (!medium) continue;
      if (endsNow) medium.stop?.();
      if (endsNow || !medium.enabled) continue;
      medium.enabled = false;
      silenced.set(medium, owner);
    }
  };
  /** A track that the client has muted meanwhile stays silent until the client unmutes it. */
  const giveBack = (isOn: (owner: SendingTrack) => boolean): void => {
    for (const [medium, owner] of silenced) {
      if (owner.isMuted || !isOn(owner)) continue;
      silenced.delete(medium);
      medium.enabled = true;
    }
  };

  const ask = (gated: GatedSender, track: unknown): Promise<void> => {
    if (track !== null) gated.asked = track;
    const asked = gated.put(track);
    const ended: Promise<void> = asked.catch(() => undefined).then(() => {
      if (gated.underWay === ended) gated.underWay = null;
    });
    gated.underWay = ended;
    return asked;
  };
  /** A capture that has ended although the client takes its device for on. Only a new one helps. */
  const isOver = ({ owner, wanted }: GatedSender): boolean => !owner.isMuted && (wanted as Medium | null)?.readyState === 'ended';
  const pass = (gated: GatedSender): Promise<void> => {
    if (isClosed || isOver(gated) || gated.wanted === null || isOff(gated.owner.source)) return ask(gated, null);
    if (!gated.underWay) return ask(gated, gated.wanted);
    gated.waiting ??= gated.underWay.then(() => {
      gated.waiting = null;
      // A track that has left its sender meanwhile must not be put on it again.
      return gated.owner.sender === gated.sender ? pass(gated) : undefined;
    });
    return gated.waiting;
  };
  const apply = (gated: GatedSender): void => { void pass(gated).catch(() => undefined); };
  const untilStill = async (gated: GatedSender): Promise<void> => {
    for (let change = gated.waiting ?? gated.underWay; change; change = gated.waiting ?? gated.underWay) await change.catch(() => undefined);
  };
  /**
   * Nothing is on the sender, or a capture that has ended. The client itself ends the capture of a camera that it mutes,
   * and a share ends for good when the person stops it in the browser.
   */
  const carriesNothing = ({ sender, owner, wanted }: GatedSender): boolean => {
    const track = sender.track as Medium | null;
    return !track || (track.readyState === 'ended' && !isShare(owner) && !(owner.isMuted && track === wanted));
  };
  /** Whether the sender of a connection that is there should carry the track that the client gave it. */
  const shouldCarry = ({ sender, owner, wanted }: GatedSender): boolean =>
    !isClosed && wanted !== null && !isOff(owner.source) && owner.sender === sender && sender.transport?.state !== 'closed';
  const isMissing = async (gated: GatedSender): Promise<boolean> => {
    const isStill = !gated.isGivenUp && (await settledWithin(untilStill(gated), CHANGE_CAP_MS));
    return shouldCarry(gated) && (!isStill || carriesNothing(gated));
  };
  /** Asks the browser once more for a track that is missing, if it has answered so far. */
  const staysEmpty = async (gated: GatedSender, isAskedAgain: boolean): Promise<boolean> => {
    if (!(await isMissing(gated))) return false;
    if (!isAskedAgain || gated.isGivenUp || gated.waiting || gated.underWay) return true;
    apply(gated);
    return isMissing(gated);
  };
  const applyAll = (): void => {
    for (const gated of inUse) {
      if (gated.owner.sender === gated.sender) apply(gated);
      else inUse.delete(gated);
    }
  };

  const wrap = (sender: Sender, owner: SendingTrack): GatedSender => {
    const gated: GatedSender = { sender, owner, wanted: null, asked: null, put: sender.replaceTrack.bind(sender), underWay: null, waiting: null, isGivenUp: false };
    known.set(sender, gated);
    sender.replaceTrack = async (next) => {
      gated.wanted = next;
      const change = pass(gated);
      if (next === null || !isTurningOn(gated.owner.source)) return change;
      if (!(await settledWithin(change, CHANGE_CAP_MS))) gated.isGivenUp = true;
      if (gated.isGivenUp) throw new Error('The browser did not change the track of the sender in time');
      return change;
    };
    return gated;
  };

  const heard = new WeakSet<SendingTrack>();
  (room as GatedRoom).localParticipant.on?.('localSenderCreated', (sender, track) => {
    const gated = known.get(sender) ?? wrap(sender, track);
    gated.owner = track;
    gated.isGivenUp = false;
    // A change from before, that was still under way, can have emptied the sender already.
    gated.wanted = sender.track ?? track.mediaStreamTrack ?? null;
    inUse.add(gated);
    if (isStopped(track.source)) silence(gated);
    if (isClosed || gated.underWay) apply(gated);
    if (heard.has(track)) return;
    heard.add(track);
    // In the same step in which the client enables the track.
    track.on?.('unmuted', () => {
      if (!isStopped(track.source)) return giveBack((owner) => owner === track);
      for (const used of inUse) if (used.owner === track) silence(used);
    });
  });

  return {
    close(): void {
      isClosed = true;
      applyAll();
    },
    open(): void {
      isClosed = false;
      applyAll();
    },
    /** Empties the senders of the devices that are off by now. The client itself only mutes a track, when it gets to it. */
    emptyTurnedOff(): void {
      for (const gated of inUse) if (isOff(gated.owner.source) && gated.owner.sender === gated.sender) apply(gated);
    },
    /**
     * Nothing of the devices that are off by now goes out from this step on, and each counts as off until it is turned
     * on, whether the client can turn it off or not. True when that is new for one of them.
     */
    stopTurnedOff(): boolean {
      const before = stopped.size;
      for (const source of SOURCES) if (isOff(source)) stopped.add(source);
      for (const gated of inUse) {
        if (!isStopped(gated.owner.source) || gated.owner.sender !== gated.sender) continue;
        silence(gated);
        apply(gated);
      }
      return stopped.size > before;
    },
    /** The tracks of these devices that the client still has on a sender. */
    tracksOf: (sources: string[]): object[] =>
      [...inUse].filter(({ owner, sender }) => owner.sender === sender && sources.includes(owner.source ?? '')).map(({ owner }) => owner),
    isStopped,
    /** These devices are on again: their senders get what they were kept from meanwhile. */
    turnedOn(sources: string[]): void {
      for (const source of sources) stopped.delete(source);
      giveBack(({ source }) => sources.includes(source ?? ''));
      for (const gated of inUse) {
        const isKept = carriesNothing(gated) || gated.underWay !== null;
        if (!isClosed && isKept && gated.wanted !== null && gated.owner.sender === gated.sender && sources.includes(gated.owner.source ?? '')) apply(gated);
      }
    },
    /** The tracks that the browser has not put on their senders, by default also at a second try and of every source. */
    async missing({ sources, isAskedAgain = true }: { sources?: string[]; isAskedAgain?: boolean } = {}): Promise<MissingTrack[]> {
      const senders = [...inUse].filter(({ owner }) => !sources || sources.includes(owner.source ?? ''));
      const isEmpty = await Promise.all(senders.map((gated) => staysEmpty(gated, isAskedAgain)));
      return senders.filter((_, index) => isEmpty[index]).map(({ owner, wanted }) => ({ track: owner, wanted: wanted as MissingTrack['wanted'] }));
    },
  };
}
