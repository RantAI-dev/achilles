import type { MediaSession } from '../../../api/media/mediaSession';
import type { SessionConsentState } from './recordingConsentFlow';
import { getConnectionConsent } from './recordingConsentSend';
import { noteDevicesNotBack, notifyRoomCheck } from './recordingRoomCheck';

/** A shorter wait is not named, so that no line flashes up. */
const NAMED_AFTER_MS = 1000;

/**
 * What keeps this person's devices from sending from a press on Withdraw on. It ends once the server has stored that
 * withdrawal or a new Stay, when the recording is over, or on another connection. A refusal does not end it.
 */
export interface SendingHold {
  /** The connection the withdrawal was made on, and the recording it is from. */
  connectionId: string;
  recordingId: string;
  /** It has lasted long enough for the page to name it. */
  isLong?: boolean;
  /** Runs until then. */
  namedTimer?: ReturnType<typeof setTimeout>;
  /** The withdrawal was not stored. The next press on Withdraw takes over from this hold. */
  isRefused?: boolean;
  /** Ends this wait and no other one. Safe to call twice. */
  release(): Promise<void>;
}

/**
 * From the press on, nothing of the person goes out: the tracks stop sending while the devices stay on. That a
 * withdrawal is open keeps any other device from going on meanwhile (recordingRoomAnswer.ts).
 */
export function holdSending(
  session: MediaSession, consent: SessionConsentState, { connectionId, recordingId }: Pick<SendingHold, 'connectionId' | 'recordingId'>
): SendingHold {
  const hold: SendingHold = {
    connectionId,
    recordingId,
    async release() {
      clearTimeout(hold.namedTimer);
      if (consent.sendingHold === hold) {
        consent.sendingHold = null;
        if (hold.isLong) notifyRoomCheck(consent.roomCheck);
      }
      const notBack = await session.resumeSending?.(hold).catch(() => undefined);
      if (notBack) noteDevicesNotBack(consent.roomCheck, notBack);
    },
  };
  consent.sendingHold = hold;
  void session.pauseSending?.(hold).catch(() => undefined);
  hold.namedTimer = setTimeout(() => {
    hold.isLong = true;
    notifyRoomCheck(consent.roomCheck);
  }, NAMED_AFTER_MS);
  return hold;
}

/** The page says that the devices stay off, so the wait itself is no longer named. It goes on, and a next press takes over from it. */
export function keepAfterRefusal(hold: SendingHold): void {
  clearTimeout(hold.namedTimer);
  hold.isLong = false;
  hold.isRefused = true;
}

/**
 * The server names a recording again that the page saw end, and a withdrawal from it is not stored: nothing goes out.
 * Only for the same recording. The server lets one run at a time, so naming another one proves that this one is over.
 */
export function holdSendingAgain(session: MediaSession, consent: SessionConsentState, recordingId: string): void {
  const { connectionId } = session.getSnapshot();
  if (!connectionId || sendingHoldOf(consent, { connectionId, recordingId })) return;
  const before = consent.sendingHold;
  const hold = holdSending(session, consent, { connectionId, recordingId });
  if (getConnectionConsent(recordingId, connectionId).isStopped) keepAfterRefusal(hold);
  void before?.release();
}

/**
 * On another connection, or none, the rules after a cut say what goes out, and a recording that is over records
 * nothing. Nothing stays stopped behind either, and a withdrawal from the next recording starts its own wait.
 * A consent belongs to its connection, and the person withdrew from the recording, not from the meeting. The next
 * connection has no Stay, so the recorder leaves it out until the person answers the notice there.
 */
export function endSendingHoldOf(consent: SessionConsentState, connectionId: string | null): void {
  const hold = consent.sendingHold;
  if (!hold) return;
  if (hold.connectionId !== connectionId || consent.roomCheck.answers?.isOver(hold.recordingId)) void hold.release();
}

/** The hold of a withdrawal from this recording on this connection. */
export function sendingHoldOf(
  consent: SessionConsentState, { connectionId, recordingId }: Pick<SendingHold, 'connectionId' | 'recordingId'>
): SendingHold | null {
  const hold = consent.sendingHold;
  return hold?.connectionId === connectionId && hold.recordingId === recordingId ? hold : null;
}
