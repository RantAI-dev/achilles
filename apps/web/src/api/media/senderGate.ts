/**
 * One gate in front of everything this person's senders carry. While it is closed every sender is empty, whatever the
 * client puts on it: another device, a new capture, a processed picture, or a track that starts again by itself. What
 * the client wanted last goes on when the gate opens.
 *
 * The client reports each sender as soon as it has made it, also on a new connection, and gives it every track through
 * `replaceTrack`. So the gate wraps that call on the sender itself. It has to be made before anything else listens for
 * new senders (publishOrder.ts), so that what they put on a sender comes through here too.
 *
 * This file names no LiveKit types, for the reason given in screenShareConfig.ts.
 */

interface Sender {
  track: unknown;
  replaceTrack(track: unknown): Promise<void>;
}

interface SendingTrack {
  sender?: unknown;
}

interface GatedRoom {
  localParticipant: {
    on?(event: 'localSenderCreated', listener: (sender: Sender, track: SendingTrack) => void): unknown;
  };
}

export function createSenderGate(room: object) {
  /** The sender of each track, with the call that puts on it what the gate lets through now. */
  const gated = new Map<SendingTrack, { sender: Sender; apply: () => void }>();
  let isClosed = false;

  /** A track that has left its sender must not be put on it again. */
  const forgetLeft = (): void => {
    for (const [track, { sender }] of gated) if (track.sender !== sender) gated.delete(track);
  };
  const applyAll = (): void => {
    forgetLeft();
    for (const { apply } of gated.values()) apply();
  };

  (room as GatedRoom).localParticipant.on?.('localSenderCreated', (sender, track) => {
    forgetLeft();
    const put = sender.replaceTrack.bind(sender);
    let wanted = sender.track;
    const pass = (): Promise<void> => put(isClosed ? null : wanted);
    sender.replaceTrack = (next) => {
      wanted = next;
      return pass();
    };
    const apply = (): void => { void pass().catch(() => undefined); };
    gated.set(track, { sender, apply });
    if (isClosed) apply();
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
  };
}
