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
 * The browser can refuse to put a track on a sender, and the client counts the track as sending all the same. So after
 * the gate has opened the senders themselves say which track is missing.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */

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
  /** The sender's own call. */
  put(track: unknown): Promise<void>;
  /** The last change that the browser was asked for, until it has ended. Never rejects. */
  underWay: Promise<void> | null;
  /** The wait of a track for that change. */
  waiting: Promise<void> | null;
}

export function createSenderGate(room: object) {
  const known = new WeakMap<Sender, GatedSender>();
  const inUse = new Set<GatedSender>();
  let isClosed = false;

  const ask = (gated: GatedSender, track: unknown): Promise<void> => {
    const asked = gated.put(track);
    const ended: Promise<void> = asked.catch(() => undefined).then(() => {
      if (gated.underWay === ended) gated.underWay = null;
    });
    gated.underWay = ended;
    return asked;
  };
  const pass = (gated: GatedSender): Promise<void> => {
    if (isClosed || gated.wanted === null) return ask(gated, null);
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
  /** Whether the sender of a connection that is there carries nothing although the client gave it a track. */
  const isEmpty = ({ sender, owner, wanted }: GatedSender): boolean =>
    !isClosed && wanted !== null && !sender.track && owner.sender === sender && sender.transport?.state !== 'closed';
  /** Asks the browser once more for a track that is missing. */
  const staysEmpty = async (gated: GatedSender): Promise<boolean> => {
    await untilStill(gated);
    if (!isEmpty(gated)) return false;
    apply(gated);
    await untilStill(gated);
    return isEmpty(gated);
  };
  const applyAll = (): void => {
    for (const gated of inUse) {
      if (gated.owner.sender === gated.sender) apply(gated);
      else inUse.delete(gated);
    }
  };

  const wrap = (sender: Sender, owner: SendingTrack): GatedSender => {
    const gated: GatedSender = { sender, owner, wanted: null, put: sender.replaceTrack.bind(sender), underWay: null, waiting: null };
    known.set(sender, gated);
    sender.replaceTrack = (next) => {
      gated.wanted = next;
      return pass(gated);
    };
    return gated;
  };

  (room as GatedRoom).localParticipant.on?.('localSenderCreated', (sender, track) => {
    const gated = known.get(sender) ?? wrap(sender, track);
    gated.owner = track;
    // A change from before, that was still under way, can have emptied the sender already.
    gated.wanted = sender.track ?? track.mediaStreamTrack ?? null;
    inUse.add(gated);
    if (isClosed || gated.underWay) apply(gated);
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
    /** The tracks that the browser has not put back on their senders, also at a second try. */
    async missing(): Promise<SendingTrack[]> {
      const senders = [...inUse];
      const isMissing = await Promise.all(senders.map(staysEmpty));
      return senders.filter((_, index) => isMissing[index]).map(({ owner }) => owner);
    },
  };
}
