import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getMeeting, joinMeeting, type JoinMeetingResponse, type MeetingDetail } from '../../../api/clients/meetings';
import { formatUserFacingError, isApiError } from '../../../api/errors';
import type { MediaDisconnectReason, MediaParticipantState, MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys, useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { getActiveRecording, type WithActiveRecording } from '../../../api/recordingContractStandIn';
import { useFeatureTransport, useMediaAdapter, useSessionEpoch } from '../../../api/RuntimeProvider';
import { participantUserIdForIdentity } from './presenceRoster';
import {
  applyInitialConnectRecordingGate, buildConsentPrompt, createSessionConsentState,
  disableLocalSessionTracks, evaluateConnectedRecording, findUnconsentedPreConnectPrompt,
  handleConnectedSnapshotConsent, isRoomRecordingConsented, resetLiveSessionConsent,
  resetSessionConsentState, resolveConsentAcceptance, resolveDetailFetchedStamp, restoreSessionTracks,
  type RecordingConsentPrompt, type RecordingConsentReason,
} from './recordingConsentFlow';
import {
  getRecordingStateVersion, getTerminalRecordingSeq, hasRecordingConsent,
  recordRecordingChange, subscribeRecordingState,
} from './recordingState';

export type { RecordingConsentPrompt, RecordingConsentReason };

export type MeetingSessionPhase =
  | 'idle'
  | 'joining'
  | 'waiting'
  | 'consent'
  | 'connected'
  | 'declined'
  | 'not_admitted'
  | 'locked'
  | 'removed'
  | 'ended';

export interface MeetingSessionState {
  phase: MeetingSessionPhase;
  session: MediaSession | null;
  snapshot: MediaSessionSnapshot | null;
  errorMessage: string | null;
  /** True after the server refused a join to a closed meeting, until the detail moves on. */
  joinRefused?: boolean;
  consentPrompt?: RecordingConsentPrompt | null;
  acceptConsent?: () => Promise<void>;
  declineConsent?: () => Promise<void>;
  join: (opts?: { micOn?: boolean; cameraOn?: boolean }) => Promise<void>;
  leave: () => Promise<void>;
  resetPhase: () => void;
}

export type UseMeetingSessionResult = MeetingSessionState & {
  consentPrompt: RecordingConsentPrompt | null;
  acceptConsent: () => Promise<void>;
  declineConsent: () => Promise<void>;
};

export function mapJoinErrorToPhase(code: string): MeetingSessionPhase | null {
  switch (code) {
    case 'meeting_not_admitted':
      return 'waiting';
    case 'meeting_rejected':
      return 'not_admitted';
    case 'meeting_locked':
      return 'locked';
    case 'meeting_ended':
      return 'ended';
    case 'not_found':
      return 'idle';
    default:
      return null;
  }
}

export function useMeetingSession(
  meeting: MeetingDetail | undefined,
  currentUserId: string
): UseMeetingSessionResult {
  const transport = useFeatureTransport('meetings');
  const mediaAdapter = useMediaAdapter();
  const sessionEpoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  const recordingStateVersion = useSyncExternalStore(
    subscribeRecordingState,
    getRecordingStateVersion
  );

  const [phase, setPhase] = useState<MeetingSessionPhase>('idle');
  const [session, setSession] = useState<MediaSession | null>(null);
  const [snapshot, setSnapshot] = useState<MediaSessionSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ meetingId: string; expiresAt: string | null } | null>(null);
  const [consentPrompt, setConsentPromptState] = useState<RecordingConsentPrompt | null>(null);

  const sessionRef = useRef<MediaSession | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const autoJoiningRef = useRef(false);
  const mountedRef = useRef(true);
  const activeIdRef = useRef<string | undefined>(meeting?.id);
  const meetingRef = useRef(meeting);
  const epochRef = useRef(sessionEpoch);
  const joinPrefsRef = useRef({ micOn: true, cameraOn: true });
  // True once the detail has shown this person as rejected on the current turned-away page.
  // Guards the readmission offer below against a stale detail that still says admitted. A refused
  // join does not set it: the cached detail can be older than that answer.
  const sawRejectedRef = useRef(false);
  const consentRef = useRef(createSessionConsentState());

  activeIdRef.current = meeting?.id;
  meetingRef.current = meeting;
  epochRef.current = sessionEpoch;

  const getDetailFetched = useCallback(
    (m: MeetingDetail | undefined, ep: number) =>
      resolveDetailFetchedStamp(queryClient, ep, m, consentRef.current.propDetail),
    [queryClient]
  );

  const setPrompt = useCallback((next: RecordingConsentPrompt | null) => {
    consentRef.current.prompt = next;
    setConsentPromptState(next);
  }, []);

  const joinRefused = Boolean(
    refused &&
      meeting &&
      meeting.id === refused.meetingId &&
      (meeting.expiresAt ?? null) === refused.expiresAt &&
      meeting.status !== 'live'
  );

  const cleanupSession = useCallback(async () => {
    unsubRef.current?.();
    unsubRef.current = null;
    const current = sessionRef.current;
    sessionRef.current = null;
    resetLiveSessionConsent(consentRef.current);
    if (mountedRef.current) {
      setSession(null);
      setSnapshot(null);
    }
    if (current) {
      try {
        await current.leave();
      } catch {
        // Ignore errors when tearing down a closing session.
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void cleanupSession();
    };
  }, [cleanupSession]);

  const resetConsentAndSessionRefs = useCallback(() => {
    autoJoiningRef.current = false;
    sawRejectedRef.current = false;
    resetSessionConsentState(consentRef.current);
    setPrompt(null);
  }, [setPrompt]);

  useEffect(() => {
    resetConsentAndSessionRefs();
    setErrorMessage(null);
    setRefused(null);
    setPhase('idle');
    void cleanupSession();
  }, [meeting?.id, sessionEpoch, cleanupSession, resetConsentAndSessionRefs]);

  const handleMeetingEnded = useCallback(
    async (targetMeetingId: string, beforeExpiresAt: string | null, requestEpoch: number) => {
      let fresh: MeetingDetail | null = null;
      try {
        fresh = await getMeeting(transport, targetMeetingId);
      } catch {
        fresh = null;
      }
      if (!mountedRef.current || activeIdRef.current !== targetMeetingId || epochRef.current !== requestEpoch) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: meetingKeys.list(requestEpoch) }).catch(() => {});
      if (fresh) {
        queryClient.setQueryData(meetingKeys.detail(requestEpoch, targetMeetingId), fresh);
        const freshExpiresAt = fresh.expiresAt ?? null;
        const movedForward =
          freshExpiresAt !== beforeExpiresAt &&
          fresh.status === 'idle' &&
          (fresh.scheduleState === 'upcoming' || fresh.scheduleState === 'grace');
        if (fresh.status === 'live' || movedForward) {
          setRefused(null);
        } else {
          setRefused({ meetingId: fresh.id, expiresAt: freshExpiresAt });
        }
        setPhase('idle');
        return;
      }
      setRefused({ meetingId: targetMeetingId, expiresAt: meetingRef.current?.expiresAt ?? null });
      setPhase('idle');
    },
    [transport, queryClient]
  );

  const handleJoinFailure = useCallback(
    async (err: unknown, targetMeetingId: string, beforeExpiresAt: string | null, requestEpoch: number) => {
      if (!mountedRef.current) return;
      if (isApiError(err) && err.code === 'meeting_ended') {
        if (activeIdRef.current === targetMeetingId && epochRef.current === requestEpoch) {
          await handleMeetingEnded(targetMeetingId, beforeExpiresAt, requestEpoch);
        }
        return;
      }
      if (isApiError(err)) {
        const mapped = mapJoinErrorToPhase(err.code);
        if (mapped) {
          setPhase(mapped);
          return;
        }
      }
      setPhase('idle');
      setErrorMessage(formatUserFacingError(err, 'Could not join the meeting. Please try again.'));
    },
    [handleMeetingEnded]
  );

  const connectWithJoin = useCallback(
    async (targetMeetingId: string, opts: { micOn: boolean; cameraOn: boolean }) => {
      const requestEpoch = epochRef.current;
      const joined = await joinMeeting(transport, targetMeetingId);
      if (epochRef.current === requestEpoch) {
        void queryClient.invalidateQueries({ queryKey: meetingKeys.list(requestEpoch) });
      }
      if (!mountedRef.current || activeIdRef.current !== targetMeetingId || epochRef.current !== requestEpoch) {
        return;
      }

      const isCall = meetingRef.current?.kind === 'call';
      const joinedActive = getActiveRecording(joined as WithActiveRecording<JoinMeetingResponse>);
      if (joinedActive) {
        recordRecordingChange(requestEpoch, {
          meetingId: targetMeetingId,
          recordingId: joinedActive.id,
          sessionNumber: joinedActive.sessionNumber,
          status: joinedActive.status,
          startedBy: joinedActive.startedBy,
          startedAt: joinedActive.startedAt,
          endedAt: null,
          endReason: null,
          updatedAt: joinedActive.updatedAt,
        });
      }
      if (!isCall && joinedActive && !hasRecordingConsent(joinedActive.id)) {
        setPrompt(
          buildConsentPrompt(joinedActive.id, 'post_join', {
            openedAtTerminalSeq: getTerminalRecordingSeq(requestEpoch, targetMeetingId),
          })
        );
        setPhase('consent');
        return;
      }
      const preConnectPrompt = findUnconsentedPreConnectPrompt({
        meeting: meetingRef.current,
        epoch: requestEpoch,
        reason: 'post_join',
        livekitToken: consentRef.current.livekitToken,
        detailFetched: getDetailFetched(meetingRef.current, requestEpoch),
      });
      if (preConnectPrompt) {
        setPrompt(preConnectPrompt);
        setPhase('consent');
        return;
      }

      await cleanupSession();
      if (!mountedRef.current || activeIdRef.current !== targetMeetingId || epochRef.current !== requestEpoch) {
        return;
      }

      const nextSession = await mediaAdapter.connect({
        serverUrl: joined.serverUrl,
        token: joined.token,
        identity: joined.identity,
        userId: currentUserId,
        meetingId: targetMeetingId,
        micOn: opts.micOn,
        cameraOn: opts.cameraOn,
        resolveParticipant: (identity) => participantUserIdForIdentity(meetingRef.current, identity),
        suppressAutoPublishIfRecording: !isCall,
        isRecordingConsented: (roomIsRecording) =>
          isRoomRecordingConsented({
            meeting: meetingRef.current,
            meetingId: targetMeetingId,
            epoch: epochRef.current,
            roomIsRecording,
            detailFetched: getDetailFetched(meetingRef.current, epochRef.current),
            livekitToken: consentRef.current.livekitToken,
            tracker: consentRef.current.runTracker,
          }),
      });
      if (!mountedRef.current || activeIdRef.current !== targetMeetingId || epochRef.current !== requestEpoch) {
        await nextSession.leave().catch(() => {});
        return;
      }

      const racePrompt = await applyInitialConnectRecordingGate({
        session: nextSession,
        meeting: meetingRef.current,
        meetingId: targetMeetingId,
        epoch: requestEpoch,
        prefs: opts,
        consent: consentRef.current,
        detailFetched: getDetailFetched(meetingRef.current, requestEpoch),
      });

      sessionRef.current = nextSession;
      const readySnap = nextSession.getSnapshot();
      setSession(nextSession);
      setSnapshot(readySnap);

      unsubRef.current = nextSession.subscribe(() => {
        if (!mountedRef.current || sessionRef.current !== nextSession) return;
        const nextSnap = nextSession.getSnapshot();
        setSnapshot(nextSnap);
        if (nextSnap.disconnectReason) {
          const outcome = disconnectOutcome(nextSnap.disconnectReason);
          setPrompt(null);
          consentRef.current.pendingConnectRestore = null;
          consentRef.current.pendingReconnectRestore = null;
          resetLiveSessionConsent(consentRef.current);
          setPhase(outcome.phase);
          if (outcome.message) setErrorMessage(outcome.message);
          void cleanupSession();
          return;
        }

        const curMeeting = meetingRef.current;
        if (!curMeeting || curMeeting.kind === 'call') return;
        const subEpoch = epochRef.current;
        handleConnectedSnapshotConsent({
          transport,
          queryClient,
          session: nextSession,
          snapshot: nextSnap,
          meeting: curMeeting,
          epoch: subEpoch,
          consent: consentRef.current,
          detailFetched: getDetailFetched(curMeeting, subEpoch),
          isSessionActive: () =>
            mountedRef.current &&
            sessionRef.current === nextSession &&
            activeIdRef.current === targetMeetingId &&
            epochRef.current === subEpoch,
          setPrompt,
        });
      });

      if (racePrompt) {
        setPrompt(racePrompt);
        setPhase('connected');
        return;
      }

      setPhase('connected');
      const notice = joinNotice(opts, readySnap.participants);
      if (notice) setErrorMessage(notice);
    },
    [transport, mediaAdapter, currentUserId, queryClient, cleanupSession, setPrompt, getDetailFetched]
  );

  const join = useCallback(
    async (opts?: { micOn?: boolean; cameraOn?: boolean }) => {
      if (!meeting) return;
      const beforeExpiresAt = meeting.expiresAt ?? null;
      const requestEpoch = epochRef.current;
      const prefs = {
        micOn: opts?.micOn ?? joinPrefsRef.current.micOn,
        cameraOn: opts?.cameraOn ?? joinPrefsRef.current.cameraOn,
      };
      joinPrefsRef.current = prefs;
      setErrorMessage(null);

      const preJoinPrompt = findUnconsentedPreConnectPrompt({
        meeting,
        epoch: requestEpoch,
        reason: 'pre_join',
        livekitToken: consentRef.current.livekitToken,
        detailFetched: getDetailFetched(meeting, requestEpoch),
      });
      if (preJoinPrompt) {
        setPrompt(preJoinPrompt);
        setPhase('consent');
        return;
      }

      setPhase('joining');
      try {
        await connectWithJoin(meeting.id, prefs);
      } catch (err) {
        await handleJoinFailure(err, meeting.id, beforeExpiresAt, requestEpoch);
      }
    },
    [meeting, connectWithJoin, handleJoinFailure, setPrompt, getDetailFetched]
  );

  const leave = useCallback(async () => {
    resetConsentAndSessionRefs();
    setErrorMessage(null);
    setPhase('idle');
    await cleanupSession();
  }, [cleanupSession, resetConsentAndSessionRefs]);

  const resetPhase = useCallback(() => {
    consentRef.current.pendingConnectRestore = null;
    consentRef.current.pendingReconnectRestore = null;
    setPrompt(null);
    setErrorMessage(null);
    setPhase('idle');
  }, [setPrompt]);

  const acceptConsent = useCallback(async () => {
    const prompt = consentRef.current.prompt;
    const currentMeeting = meetingRef.current;
    if (!prompt || !currentMeeting) return;
    const targetMeetingId = currentMeeting.id;
    const currentEpoch = epochRef.current;
    const activeSession = sessionRef.current;
    const acceptance = resolveConsentAcceptance({
      prompt,
      meeting: currentMeeting,
      epoch: currentEpoch,
      isRecordingNow: Boolean(activeSession?.getSnapshot().isRecording),
      tracker: consentRef.current.runTracker,
      detailFetched: getDetailFetched(currentMeeting, currentEpoch),
    });
    if (acceptance.kind === 'reprompt') {
      setPrompt(acceptance.nextPrompt);
      return;
    }
    if (acceptance.nextLivekitToken) {
      consentRef.current.livekitToken = acceptance.nextLivekitToken;
    }
    setPrompt(null);

    if (prompt.reason === 'pre_join' || prompt.reason === 'lobby' || prompt.reason === 'post_join') {
      const beforeExpiresAt = currentMeeting.expiresAt ?? null;
      setPhase('joining');
      try {
        await connectWithJoin(targetMeetingId, joinPrefsRef.current);
      } catch (err) {
        await handleJoinFailure(err, targetMeetingId, beforeExpiresAt, currentEpoch);
      }
      return;
    }

    if (!activeSession) return;
    const isSameActiveSession = () =>
      mountedRef.current &&
      sessionRef.current === activeSession &&
      activeIdRef.current === targetMeetingId &&
      epochRef.current === currentEpoch;

    if (prompt.reason === 'connect_race') {
      const restore = consentRef.current.pendingConnectRestore;
      consentRef.current.pendingConnectRestore = null;
      if (!restore) return;
      if (!(await restoreSessionTracks(activeSession, restore, isSameActiveSession))) return;
      const notice = joinNotice(restore, activeSession.getSnapshot().participants);
      if (notice) setErrorMessage(notice);
      return;
    }

    if (prompt.reason === 'reconnect') {
      consentRef.current.pendingConnectRestore = null;
      const restore = consentRef.current.pendingReconnectRestore;
      consentRef.current.pendingReconnectRestore = null;
      if (!restore) return;
      await restoreSessionTracks(activeSession, restore, isSameActiveSession);
    }
  }, [connectWithJoin, handleJoinFailure, setPrompt, getDetailFetched]);

  const declineConsent = useCallback(async () => {
    const prompt = consentRef.current.prompt;
    setPrompt(null);
    consentRef.current.pendingConnectRestore = null;
    consentRef.current.pendingReconnectRestore = null;
    if (!prompt) return;
    if (prompt.reason === 'pre_join' || prompt.reason === 'lobby' || prompt.reason === 'post_join') {
      setPhase('idle');
      return;
    }
    if (sessionRef.current) {
      await disableLocalSessionTracks(sessionRef.current);
    }
    await leave();
  }, [leave, setPrompt]);

  useEffect(() => {
    if (
      phase !== 'waiting' &&
      phase !== 'declined' &&
      phase !== 'not_admitted' &&
      phase !== 'removed'
    ) {
      sawRejectedRef.current = false;
      return;
    }
    if (!meeting) return;
    const me = meeting.participants.find((p) => p.userId === currentUserId);
    if (me?.admissionState === 'rejected') sawRejectedRef.current = true;
    // Turned away or removed earlier: once the host lets this person in again (admitted, or
    // pending again after a lobby re-invite), offer Join on this page without a reload. Never
    // connect by itself: they did not ask at this moment, unlike a lobby admission they await.
    // The rejected sighting matters: right after a kick the cached detail can still say
    // admitted, and offering Join then would skip the removed view entirely.
    if (phase !== 'waiting') {
      // Nobody can be let into an ended meeting. The removed view stays: a kick that empties the
      // room ends the meeting, and the person must still read that they were removed.
      if (phase !== 'removed' && meeting.status === 'ended') {
        setPhase('ended');
        return;
      }
      if (
        sawRejectedRef.current &&
        (me?.admissionState === 'admitted' || me?.admissionState === 'pending')
      ) {
        sawRejectedRef.current = false;
        setPhase('idle');
      }
      return;
    }
    if (meeting.status === 'ended') {
      setPhase('ended');
      return;
    }
    if (meeting.status === 'idle' && me?.admissionState === 'pending') {
      setPhase('idle');
      return;
    }
    if (me?.admissionState === 'rejected') {
      setPhase('declined');
      return;
    }
    if (me?.admissionState === 'admitted' && !autoJoiningRef.current) {
      const requestEpoch = epochRef.current;
      const lobbyPrompt = findUnconsentedPreConnectPrompt({
        meeting,
        epoch: requestEpoch,
        reason: 'lobby',
        livekitToken: consentRef.current.livekitToken,
        detailFetched: getDetailFetched(meeting, requestEpoch),
      });
      if (lobbyPrompt) {
        setPrompt(lobbyPrompt);
        setPhase('consent');
        return;
      }

      autoJoiningRef.current = true;
      const targetId = meeting.id;
      const beforeExpiresAt = meeting.expiresAt ?? null;
      void connectWithJoin(targetId, joinPrefsRef.current)
        .catch((err) => handleJoinFailure(err, targetId, beforeExpiresAt, requestEpoch))
        .finally(() => {
          autoJoiningRef.current = false;
        });
    }
  }, [phase, meeting, currentUserId, connectWithJoin, handleJoinFailure, setPrompt, getDetailFetched]);

  useEffect(() => {
    if (phase !== 'connected' || !meeting || meeting.kind === 'call') return;
    const { nextLivekitToken, nextPrompt } = evaluateConnectedRecording({
      meeting,
      epoch: sessionEpoch,
      livekitRecording: Boolean(snapshot?.isRecording),
      livekitToken: consentRef.current.livekitToken,
      tracker: consentRef.current.runTracker,
      openPrompt: consentRef.current.prompt,
      detailFetched: getDetailFetched(meeting, sessionEpoch),
    });
    consentRef.current.livekitToken = nextLivekitToken;
    if (nextPrompt !== consentRef.current.prompt) {
      setPrompt(nextPrompt);
    }
  }, [phase, meeting, snapshot?.isRecording, sessionEpoch, recordingStateVersion, setPrompt, getDetailFetched]);

  return {
    phase,
    session,
    snapshot,
    errorMessage,
    joinRefused,
    consentPrompt,
    acceptConsent,
    declineConsent,
    join,
    leave,
    resetPhase,
  };
}

/** Tells the user which requested device did not start, since the join goes ahead without it. */
export function joinNotice(
  requested: { micOn: boolean; cameraOn: boolean },
  participants: MediaParticipantState[]
): string | null {
  const local = participants.find((p) => p.isLocal);
  if (!local) return null;
  const missing = [
    requested.micOn && !local.micOn ? 'microphone' : null,
    requested.cameraOn && !local.cameraOn ? 'camera' : null,
  ].filter((d): d is string => d !== null);
  if (missing.length === 0) return null;
  const pronoun = missing.length === 1 ? 'it' : 'them';
  return `Your ${missing.join(' and ')} could not start, so you joined with ${pronoun} off.`;
}

/** Where a session that ended on its own leaves the user; a dropped connection goes back to the join view. */
export function disconnectOutcome(reason: MediaDisconnectReason): {
  phase: MeetingSessionPhase;
  message: string | null;
} {
  if (reason === 'removed') return { phase: 'removed', message: null };
  if (reason === 'room_closed') return { phase: 'ended', message: null };
  if (reason === 'left') return { phase: 'idle', message: null };
  return { phase: 'idle', message: 'You lost the connection to the meeting. Join again to continue.' };
}
