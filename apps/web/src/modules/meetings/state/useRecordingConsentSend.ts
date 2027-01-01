import { useCallback, useEffect, useSyncExternalStore, type RefObject } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { DevicesNotBack, MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import {
  getConnectionConsent,
  getConsentSendVersion,
  hasWithdrawn,
  observeConnection,
  retryStay as storeStayAgain,
  stayAfterWithdrawal,
  subscribeConsentSend,
  syncConsent,
  withdrawConsent,
  type ConnectionConsent,
  type ConsentTarget,
} from './recordingConsentSend';
import { bringBackAfterWithdrawal, followWithdrawal, turnOffForWithdrawal } from './recordingRoomAnswer';
import { roomCheckLine, subscribeRoomCheck, type DevicesBack, type RoomCheckLine } from './recordingRoomCheck';
import { endSendingHoldOf, holdSending, keepAfterRefusal, sendingHoldOf } from './recordingSendingWait';
import type { RecordingConsentPrompt, resolveDetailFetchedStamp, SessionConsentState } from './recordingConsentFlow';
import { getEffectiveActiveRecording, hasRecordingConsent } from './recordingState';

export interface RecordingConsentControlsState {
  canWithdraw: boolean;
  isWithdrawing: boolean;
  withdrawFailure: ConnectionConsent['withdrawFailure'];
  /**
   * The person agreed and no stored answer says so. `not_stored` only where the page lets a person take the answer back:
   * the server has said that it is not stored, or no device is on. `not_confirmed` in every other case.
   */
  stayLine: 'not_stored' | 'not_confirmed' | null;
  isStoring: boolean;
  /** The open notice is about a recording this page withdrew from. */
  afterWithdrawal: boolean;
  /** Why a device is off while no notice says so. */
  roomCheck: RoomCheckLine | null;
  /** The devices that the page has just turned on again by itself. */
  devicesBack: DevicesBack | null;
  /** The devices that could not send again after a wait and are off now. */
  devicesNotBack: DevicesNotBack | null;
  /** A withdrawal was not stored and the devices are off: the person can stay in the recording after all. */
  canStay: boolean;
  withdraw: () => void;
  stay: () => void;
  retryStay: () => void;
}

export function useRecordingConsentSend(params: {
  transport: Transport;
  meeting: MeetingDetail | undefined;
  epoch: number;
  snapshot: MediaSessionSnapshot | null;
  prompt: RecordingConsentPrompt | null;
  detailFetched: (meeting: MeetingDetail | undefined, epoch: number) => ReturnType<typeof resolveDetailFetchedStamp>;
  session: MediaSession | null;
  sessionRef: RefObject<MediaSession | null>;
  consent: SessionConsentState;
}): RecordingConsentControlsState {
  const { transport, meeting, epoch, snapshot, prompt, session, sessionRef, consent } = params;
  const { roomCheck } = consent;
  useSyncExternalStore(subscribeConsentSend, getConsentSendVersion);
  useSyncExternalStore(
    useCallback((listener: () => void) => subscribeRoomCheck(roomCheck, listener), [roomCheck]),
    () => roomCheck.version
  );

  // Only a recording the server names can be answered; the media room's flag alone has no id.
  const effective =
    meeting && meeting.kind !== 'call'
      ? getEffectiveActiveRecording(meeting, epoch, false, null, params.detailFetched(meeting, epoch))
      : null;
  const isStopping = effective?.status === 'stopping';
  // After a cut only the server's own answer says which recording an earlier Stay may be sent for.
  const isKnown = !roomCheck.awaitingAnswer && effective?.recordingId !== roomCheck.replacedRecordingId;
  const recordingId = isKnown ? (effective?.recordingId ?? null) : null;
  const connectionId = snapshot?.connectionId ?? null;
  const withdrawTarget: ConsentTarget | null =
    meeting && recordingId && connectionId && !prompt && snapshot?.connection === 'connected'
      ? { transport, meetingId: meeting.id, recordingId, connectionId }
      : null;
  // While it is stopping, the server still takes a withdrawal and no longer a Stay.
  const target = isStopping ? null : withdrawTarget;

  // A call is not recorded, so its session has no part in any of this.
  const visitedId = meeting && meeting.kind !== 'call' ? meeting.id : null;
  useEffect(() => {
    if (visitedId === null) return;
    observeConnection(visitedId, connectionId);
    endSendingHoldOf(consent, connectionId);
    syncConsent(visitedId, target, snapshot?.reconnectEpoch ?? 0);
    if (isStopping) consent.stoppingRecordingId = effective.recordingId;
  });
  useEffect(() => {
    if (visitedId === null) return undefined;
    return () => {
      observeConnection(visitedId, null);
      syncConsent(visitedId, null, 0);
    };
  }, [visitedId]);

  const withdraw = useCallback(() => {
    if (!withdrawTarget || !session) return;
    const clickedOn = sessionRef.current;
    if (!clickedOn) return;
    const isSame = () => sessionRef.current === clickedOn;
    const before = consent.sendingHold;
    // A withdrawal is under way.
    if (before && !before.isRefused) return;
    const { recordingId } = withdrawTarget;
    holdSending(clickedOn, consent, withdrawTarget);
    // Only now, so that nothing goes out between the two.
    void before?.release();
    followWithdrawal(consent, recordingId);
    void withdrawConsent(withdrawTarget, async () => {
      if (isSame()) await turnOffForWithdrawal(clickedOn, consent, recordingId);
    }, {
      onRefused: () => {
        const hold = isSame() ? sendingHoldOf(consent, withdrawTarget) : null;
        if (hold) keepAfterRefusal(hold);
      },
      isOver: () => consent.roomCheck.answers?.isOver(recordingId) ?? false,
    }).then((outcome) => {
      // A session that the person has left sends nothing more, so the answer ends no wait there.
      if (outcome !== 'done' || !isSame()) return undefined;
      const hold = sendingHoldOf(consent, withdrawTarget);
      // In the same step as the answer, so that what the person wants on is still what it was at the press.
      bringBackAfterWithdrawal(clickedOn, consent, isSame, recordingId);
      return hold?.release();
    });
  }, [withdrawTarget, session, sessionRef, consent]);
  const stay = useCallback(() => {
    const clickedOn = sessionRef.current;
    if (!target || !clickedOn) return;
    const isSame = () => sessionRef.current === clickedOn;
    void stayAfterWithdrawal(target).then((isStored) => {
      if (!isStored || !isSame()) return undefined;
      bringBackAfterWithdrawal(clickedOn, consent, isSame, target.recordingId, true);
      return sendingHoldOf(consent, target)?.release();
    });
  }, [target, sessionRef, consent]);
  const retryStay = useCallback(() => {
    if (target) storeStayAgain(target);
  }, [target]);

  const enforced = effective?.activeRecording?.isConsentEnforced === true;
  const agreed = withdrawTarget !== null && hasRecordingConsent(withdrawTarget.recordingId);
  const stored = withdrawTarget ? getConnectionConsent(withdrawTarget.recordingId, withdrawTarget.connectionId) : null;
  // The devices are off until an answer, so the way out stays even when the recorder no longer enforces consent.
  const canStay = target !== null && agreed && (stored?.isStopped ?? false);

  const isUnstored = target !== null && agreed && (stored?.notStored ?? false);
  const isStoring = stored?.isStoring ?? false;
  const stayLine = (): RecordingConsentControlsState['stayLine'] => {
    if (!isUnstored) return null;
    // The devices are held, so nothing of the person is recorded. While a Stay is under way that is about to change.
    if (canStay) return isStoring ? null : 'not_stored';
    // Only with `enforced` does a refused Stay say more than that.
    return !enforced || isStoring || stored?.mayBeStored ? 'not_confirmed' : 'not_stored';
  };

  const isLineHidden = (prompt && !prompt.leftOutUntilStay) || !snapshot;
  const line = isLineHidden ? null : roomCheckLine(roomCheck, consent.sendingHold?.isLong === true);
  const openLine = stored?.withdrawFailure === 'unsupported' ? 'withdrawal_refused' : 'withdrawal_open';

  return {
    canWithdraw: enforced && agreed && stored?.withdrawFailure !== 'unsupported',
    isWithdrawing: stored?.isWithdrawing ?? false,
    withdrawFailure: stored?.withdrawFailure ?? null,
    stayLine: stayLine(),
    isStoring,
    afterWithdrawal: Boolean(prompt?.recordingId && hasWithdrawn(prompt.recordingId)),
    roomCheck: line !== 'withdrawal_open' ? line : isStopping ? `${openLine}_at_stop` : openLine,
    devicesBack: !isLineHidden && (line === null || line === 'share_stopped') ? roomCheck.devicesBack : null,
    devicesNotBack: isLineHidden ? null : roomCheck.devicesNotBack,
    canStay,
    withdraw,
    stay,
    retryStay,
  };
}
