import type { MediaSession } from '../../../api/media/mediaSession';
import type { SessionConsentState } from './recordingConsentFlow';

/** What keeps this person's devices from sending between a press on Withdraw and the server's answer. */
export interface SendingHold {
  /** The connection the withdrawal was made on. */
  connectionId: string;
  /** Lets the devices send again, once. Safe to call twice. */
  release(): Promise<void>;
}

/**
 * From the press on, nothing of the person goes out: the tracks stop sending while the devices stay on. That a
 * withdrawal is open keeps any other device from going on meanwhile (recordingRoomAnswer.ts).
 */
export function holdSending(session: MediaSession, consent: SessionConsentState, connectionId: string): SendingHold {
  const pausing = session.pauseSending?.().catch(() => undefined);
  let resumed: Promise<void> | null = null;
  const hold: SendingHold = {
    connectionId,
    release() {
      if (consent.sendingHold === hold) consent.sendingHold = null;
      resumed ??= Promise.resolve(pausing).then(() => session.resumeSending?.().catch(() => undefined));
      return resumed;
    },
  };
  consent.sendingHold = hold;
  return hold;
}

/** On another connection, or none, the rules after a cut say what goes out. Nothing stays stopped behind them. */
export function endSendingHoldOf(consent: SessionConsentState, connectionId: string | null): void {
  if (consent.sendingHold && consent.sendingHold.connectionId !== connectionId) void consent.sendingHold.release();
}
