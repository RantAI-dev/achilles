import { useCallback, useEffect, useSyncExternalStore, type RefObject } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { disableLocalSessionTracks } from './consentSessionTracks';
import {
  getConnectionConsent,
  getConsentSendVersion,
  hasWithdrawn,
  observeConnection,
  retryStay as storeStayAgain,
  subscribeConsentSend,
  syncConsent,
  withdrawConsent,
  type ConnectionConsent,
  type ConsentTarget,
} from './recordingConsentSend';
import { roomCheckLine, subscribeRoomCheck, type RoomCheck, type RoomCheckLine } from './recordingRoomCheck';
import type { RecordingConsentPrompt, resolveDetailFetchedStamp } from './recordingConsentFlow';
import { getEffectiveActiveRecording, hasRecordingConsent } from './recordingState';

export interface RecordingConsentControlsState {
  canWithdraw: boolean;
  isWithdrawing: boolean;
  withdrawFailure: ConnectionConsent['withdrawFailure'];
  /** Set only while the recorder enforces consent: the person agreed and no row says so. */
  notStored: boolean;
  isStoring: boolean;
  /** The open notice is about a recording this page withdrew from. */
  afterWithdrawal: boolean;
  /** Why a device is off while no notice says so. */
  roomCheck: RoomCheckLine | null;
  withdraw: () => void;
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
  roomCheck: RoomCheck;
}): RecordingConsentControlsState {
  const { transport, meeting, epoch, snapshot, prompt, session, sessionRef, roomCheck } = params;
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
  const open = effective?.status === 'starting' || effective?.status === 'recording';
  // After a cut only the server's own answer says which recording an earlier Stay may be sent for.
  const isKnown = !roomCheck.awaitingAnswer && effective?.recordingId !== roomCheck.replacedRecordingId;
  const recordingId = open && isKnown ? (effective?.recordingId ?? null) : null;
  const connectionId = snapshot?.connectionId ?? null;
  const target: ConsentTarget | null =
    meeting && recordingId && connectionId && !prompt && snapshot?.connection === 'connected'
      ? { transport, meetingId: meeting.id, recordingId, connectionId }
      : null;

  useEffect(() => {
    observeConnection(connectionId);
    syncConsent(target, snapshot?.reconnectEpoch ?? 0);
  });
  useEffect(
    () => () => {
      observeConnection(null);
      syncConsent(null, 0);
    },
    []
  );

  const withdraw = useCallback(() => {
    if (!target || !session) return;
    const clickedOn = sessionRef.current;
    void withdrawConsent(target, async () => {
      if (sessionRef.current === clickedOn) await disableLocalSessionTracks(session);
    });
  }, [target, session, sessionRef]);
  const retryStay = useCallback(() => {
    if (target) storeStayAgain(target);
  }, [target]);

  const enforced = effective?.activeRecording?.consentEnforced === true;
  const answered = enforced && target !== null && hasRecordingConsent(target.recordingId);
  const stored = target ? getConnectionConsent(target.recordingId, target.connectionId) : null;

  return {
    canWithdraw: answered,
    isWithdrawing: stored?.isWithdrawing ?? false,
    withdrawFailure: stored?.withdrawFailure ?? null,
    notStored: answered && (stored?.notStored ?? false),
    isStoring: stored?.isStoring ?? false,
    afterWithdrawal: Boolean(prompt?.recordingId && hasWithdrawn(prompt.recordingId)),
    roomCheck: (prompt && !prompt.leftOutUntilStay) || !snapshot ? null : roomCheckLine(roomCheck, params.detailFetched(meeting, epoch)?.atMs ?? null),
    withdraw,
    retryStay,
  };
}
