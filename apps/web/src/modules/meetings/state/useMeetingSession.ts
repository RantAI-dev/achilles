import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getMeeting, joinMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import { formatUserFacingError, isApiError } from '../../../api/errors';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys, useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { useFeatureTransport, useMediaAdapter, useSessionEpoch } from '../../../api/RuntimeProvider';
import { createDeviceChoice, joinNoticeOf, type JoinDeviceChoice } from './deviceChoice';
import {
  disconnectOutcome,
  joinNotice,
  mapJoinErrorToPhase,
  type MeetingSessionPhase,
} from './meetingSessionOutcomes';
import { endVisit, startVisit, type MeetingVisit } from './meetingVisit';
import { participantUserIdForIdentity } from './presenceRoster';
import {
  applyInitialConnectRecordingGate, buildConsentPrompt, createSessionConsentState,
  disableLocalSessionTracks, evaluateConnectedRecording, findUnconsentedPreConnectPrompt, resetLiveSessionConsent,
  resetSessionConsentState, resolveConsentAcceptance, resolveDetailFetchedStamp,
  type RecordingConsentPrompt, type RecordingConsentReason,
} from './recordingConsentFlow';
import { followLiveNotice } from './recordingLiveNotice';
import { wrapSessionMediaControls } from './recordingMediaControls';
import { createRoomAnswers, handleConnectedSnapshotConsent, noteJoinAnswer, resumeAfterStay } from './recordingRoomAnswer';
import {
  getRecordingStateVersion, getTerminalRecordingSeq, hasRecordingConsent, nextRecordingClockSeq, subscribeRecordingState,
} from './recordingState';
import { useRecordingConsentSend, type RecordingConsentControlsState } from './useRecordingConsentSend';

export type { MeetingSessionPhase, RecordingConsentPrompt, RecordingConsentReason };
export { disconnectOutcome, joinNotice, mapJoinErrorToPhase };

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
  consentControls?: RecordingConsentControlsState;
  /** The microphone and camera switches before the call. */
  deviceChoice?: JoinDeviceChoice;
  join: (opts?: { micOn?: boolean; cameraOn?: boolean }) => Promise<void>;
  leave: () => Promise<void>;
  resetPhase: () => void;
}

export type UseMeetingSessionResult = MeetingSessionState & {
  consentPrompt: RecordingConsentPrompt | null;
  acceptConsent: () => Promise<void>;
  declineConsent: () => Promise<void>;
  consentControls: RecordingConsentControlsState;
  deviceChoice: JoinDeviceChoice;
};

export function useMeetingSession(
  meeting: MeetingDetail | undefined,
  currentUserId: string
): UseMeetingSessionResult {
  const transport = useFeatureTransport('meetings');
  const mediaAdapter = useMediaAdapter();
  const sessionEpoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  const recordingStateVersion = useSyncExternalStore(subscribeRecordingState, getRecordingStateVersion);

  const [phase, setPhase] = useState<MeetingSessionPhase>('idle');
  const [session, setSession] = useState<MediaSession | null>(null);
  const [snapshot, setSnapshot] = useState<MediaSessionSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ meetingId: string; expiresAt: string | null } | null>(null);
  const [consentPrompt, setConsentPromptState] = useState<RecordingConsentPrompt | null>(null);

  const sessionRef = useRef<MediaSession | null>(null);
  const visitRef = useRef<MeetingVisit | null>(null);
  const unsubRef = useRef<(() => void) | null>(null);
  const autoJoiningRef = useRef(false);
  const mountedRef = useRef(true);
  const activeIdRef = useRef<string | undefined>(meeting?.id);
  const meetingRef = useRef(meeting);
  const epochRef = useRef(sessionEpoch);
  const [deviceChoice] = useState(createDeviceChoice);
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

  /** Closes the media session only. The visit goes on, so what was answered for it stays. */
  const cleanupSession = useCallback(async () => {
    unsubRef.current?.();
    unsubRef.current = null;
    const current = sessionRef.current;
    sessionRef.current = null;
    deviceChoice.close();
    resetLiveSessionConsent(consentRef.current);
    if (mountedRef.current) {
      setSession(null);
      setSnapshot(null);
    }
    try {
      await current?.leave();
    } catch {
      // Ignore errors when tearing down a closing session.
    }
  }, [deviceChoice]);

  /** Every end of a visit comes through here, with or without a media session. */
  const finishVisit = useCallback(() => {
    endVisit(visitRef);
    return cleanupSession();
  }, [cleanupSession]);

  // In development React also runs the effects below again right after the mount, when the call dock has already
  // asked to join. A call has no answer to forget, and `isStale` ends a join whose page is gone.
  const leavePage = useCallback(
    () => (visitRef.current?.isCall ? cleanupSession() : finishVisit()),
    [cleanupSession, finishVisit]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void leavePage();
    };
  }, [leavePage]);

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
    void leavePage();
    deviceChoice.startFor(sessionEpoch);
  }, [meeting?.id, sessionEpoch, leavePage, resetConsentAndSessionRefs, deviceChoice]);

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
    async (err: unknown, visit: MeetingVisit, beforeExpiresAt: string | null, requestEpoch: number) => {
      if (visitRef.current !== visit) return;
      void finishVisit();
      if (isApiError(err) && err.code === 'meeting_ended') {
        await handleMeetingEnded(visit.meetingId, beforeExpiresAt, requestEpoch);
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
    [handleMeetingEnded, finishVisit]
  );

  const connectWithJoin = useCallback(
    async (visit: MeetingVisit) => {
      const { meetingId: targetMeetingId, isCall } = visit;
      const requestEpoch = epochRef.current;
      const isStale = () =>
        visitRef.current !== visit ||
        !mountedRef.current ||
        activeIdRef.current !== targetMeetingId ||
        epochRef.current !== requestEpoch;
      const asked = { atMs: Date.now(), seq: nextRecordingClockSeq() };
      const joined = await joinMeeting(transport, targetMeetingId);
      if (epochRef.current === requestEpoch) {
        void queryClient.invalidateQueries({ queryKey: meetingKeys.list(requestEpoch) });
      }
      if (isStale()) return;

      const joinedActive = isCall ? null : noteJoinAnswer(requestEpoch, targetMeetingId, joined, asked);
      if (joinedActive && !hasRecordingConsent(joinedActive.id)) {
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
      if (isStale()) return;

      const answers = createRoomAnswers({
        transport, queryClient, consent: consentRef.current, meetingId: targetMeetingId,
        epoch: () => epochRef.current, meeting: () => meetingRef.current, detailFetched: getDetailFetched,
      });
      consentRef.current.roomCheck.answers = answers;
      const nextSession = await mediaAdapter.connect({
        serverUrl: joined.serverUrl,
        token: joined.token,
        identity: joined.identity,
        userId: currentUserId,
        meetingId: targetMeetingId,
        ...deviceChoice.copy(),
        deviceChoice: deviceChoice.whileCurrent(() => !isStale()),
        resolveParticipant: (identity) => participantUserIdForIdentity(meetingRef.current, identity),
        suppressAutoPublishIfRecording: !isCall,
        isRecordingConsented: answers.mayPublish,
      });
      if (isStale()) {
        await nextSession.leave().catch(() => {});
        return;
      }

      const racePrompt = await applyInitialConnectRecordingGate({
        session: nextSession,
        meeting: meetingRef.current,
        meetingId: targetMeetingId,
        epoch: requestEpoch,
        prefs: deviceChoice.copy(),
        consent: consentRef.current,
        detailFetched: getDetailFetched(meetingRef.current, requestEpoch),
        isStale,
      });
      if (isStale()) {
        await nextSession.leave().catch(() => {});
        return;
      }

      sessionRef.current = nextSession;
      const isCurrent = () => sessionRef.current === nextSession && !isStale();
      if (racePrompt) setPrompt(racePrompt);
      const buttons = wrapSessionMediaControls(nextSession, consentRef.current, isCurrent);
      setSession(deviceChoice.open(buttons, joinNoticeOf(consentRef.current, setPrompt)));
      const readySnap = nextSession.getSnapshot();
      setSnapshot(readySnap);

      const followSession = () => {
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
          void finishVisit();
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
      };
      unsubRef.current = nextSession.subscribe(followSession);

      // The connection was cut or closed before the page followed it.
      if (readySnap.disconnectReason || readySnap.reconnectEpoch || readySnap.connection === 'reconnecting') followSession();
      if (isStale()) return;
      if (racePrompt) {
        setPhase('connected');
        return;
      }

      setPhase('connected');
      const notice = joinNotice(deviceChoice, readySnap.participants);
      if (notice) setErrorMessage(notice);
    },
    [transport, mediaAdapter, currentUserId, queryClient, cleanupSession, finishVisit, setPrompt, getDetailFetched, deviceChoice]
  );

  const join = useCallback(
    async (opts?: { micOn?: boolean; cameraOn?: boolean }) => {
      if (!meeting) return;
      const beforeExpiresAt = meeting.expiresAt ?? null;
      const requestEpoch = epochRef.current;
      if (opts) deviceChoice.choose(opts);
      setErrorMessage(null);
      const visit = startVisit(visitRef, meeting);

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
        await connectWithJoin(visit);
      } catch (err) {
        await handleJoinFailure(err, visit, beforeExpiresAt, requestEpoch);
      }
    },
    [meeting, connectWithJoin, handleJoinFailure, setPrompt, getDetailFetched, deviceChoice]
  );

  const leave = useCallback(async () => {
    resetConsentAndSessionRefs();
    setErrorMessage(null);
    setPhase('idle');
    await finishVisit();
  }, [finishVisit, resetConsentAndSessionRefs]);

  const resetPhase = useCallback(() => {
    consentRef.current.pendingConnectRestore = null;
    consentRef.current.pendingReconnectRestore = null;
    setPrompt(null);
    setErrorMessage(null);
    setPhase('idle');
    void finishVisit();
  }, [setPrompt, finishVisit]);

  const acceptConsent = useCallback(async () => {
    const prompt = consentRef.current.prompt;
    const currentMeeting = meetingRef.current;
    const visit = visitRef.current;
    if (!prompt || !currentMeeting || !visit) return;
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
        await connectWithJoin(visit);
      } catch (err) {
        await handleJoinFailure(err, visit, beforeExpiresAt, currentEpoch);
      }
      return;
    }

    if (!activeSession) return;
    const isSameActiveSession = () =>
      mountedRef.current &&
      sessionRef.current === activeSession &&
      activeIdRef.current === targetMeetingId &&
      epochRef.current === currentEpoch;

    const restored = await resumeAfterStay({
      prompt, session: activeSession, consent: consentRef.current, isSessionActive: isSameActiveSession,
    });
    const notice = restored && prompt.reason === 'connect_race' && joinNotice(deviceChoice.withoutTurnedOff(restored), activeSession.getSnapshot().participants);
    if (notice) setErrorMessage(notice);
  }, [connectWithJoin, handleJoinFailure, setPrompt, getDetailFetched, deviceChoice]);

  const declineConsent = useCallback(async () => {
    const { prompt } = consentRef.current;
    const visit = visitRef.current, activeSession = sessionRef.current;
    setPrompt(null);
    consentRef.current.pendingConnectRestore = consentRef.current.pendingReconnectRestore = null;
    if (!prompt) return;
    if (prompt.reason === 'pre_join' || prompt.reason === 'lobby' || prompt.reason === 'post_join') {
      setPhase('idle');
      return void (await finishVisit());
    }
    if (activeSession) {
      consentRef.current.isLeaving = true;
      // The devices may still be on their way off since a live notice opened, whatever the snapshot says.
      const isLive = prompt.reason === 'live_start';
      await disableLocalSessionTracks(activeSession, { every: isLive, isWaitingForAll: isLive });
      if (visitRef.current !== visit || sessionRef.current !== activeSession) {
        return void (await activeSession.leave().catch(() => {}));
      }
    }
    await leave();
  }, [leave, setPrompt, finishVisit]);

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
      const visit = startVisit(visitRef, meeting);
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
      const beforeExpiresAt = meeting.expiresAt ?? null;
      void connectWithJoin(visit)
        .catch((err) => handleJoinFailure(err, visit, beforeExpiresAt, requestEpoch))
        .finally(() => {
          autoJoiningRef.current = false;
        });
    }
  }, [phase, meeting, currentUserId, connectWithJoin, handleJoinFailure, setPrompt, getDetailFetched]);

  useEffect(() => deviceChoice.recheck(), [meeting, recordingStateVersion, deviceChoice]);

  const { roomCheck, runTracker } = consentRef.current;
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
      roomCheck,
    });
    consentRef.current.livekitToken = nextLivekitToken;
    const activeSession = sessionRef.current;
    followLiveNotice({
      session: activeSession, consent: consentRef.current, next: nextPrompt, setPrompt,
      isSessionActive: () => mountedRef.current && activeSession !== null && sessionRef.current === activeSession,
    });
  }, [phase, meeting, snapshot?.isRecording, runTracker.outdatedSeq, sessionEpoch, recordingStateVersion, roomCheck, roomCheck.isHolding, setPrompt, getDetailFetched]);

  const consentControls = useRecordingConsentSend({
    transport, meeting, epoch: sessionEpoch, snapshot, session, sessionRef, prompt: consentPrompt, detailFetched: getDetailFetched,
    consent: consentRef.current,
  });

  return {
    phase,
    session,
    snapshot,
    errorMessage,
    joinRefused,
    consentPrompt,
    acceptConsent,
    declineConsent,
    consentControls,
    deviceChoice,
    join,
    leave,
    resetPhase,
  };
}
