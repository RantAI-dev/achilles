import { useCallback, useEffect, useRef, useState } from 'react';
import { getMeeting, joinMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import { meetingKeys, useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { formatUserFacingError, isApiError } from '../../../api/errors';
import type {
  MediaDisconnectReason,
  MediaParticipantState,
  MediaSession,
  MediaSessionSnapshot,
} from '../../../api/media/mediaSession';
import {
  useFeatureTransport,
  useMediaAdapter,
  useSessionEpoch,
} from '../../../api/RuntimeProvider';
import { participantUserIdForIdentity } from './presenceRoster';

export type MeetingSessionPhase =
  | 'idle'
  | 'joining'
  | 'waiting'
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
  join: (opts?: { micOn?: boolean; cameraOn?: boolean }) => Promise<void>;
  leave: () => Promise<void>;
  resetPhase: () => void;
}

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
): MeetingSessionState {
  const transport = useFeatureTransport('meetings');
  const mediaAdapter = useMediaAdapter();
  const sessionEpoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();

  const [phase, setPhase] = useState<MeetingSessionPhase>('idle');
  const [session, setSession] = useState<MediaSession | null>(null);
  const [snapshot, setSnapshot] = useState<MediaSessionSnapshot | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ meetingId: string; expiresAt: string | null } | null>(null);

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

  activeIdRef.current = meeting?.id;
  meetingRef.current = meeting;
  epochRef.current = sessionEpoch;

  // Derived, never timed: the refusal holds only while the detail still shows the same meeting
  // and expiry as the refreshed answer, and the meeting is not live.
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

  // Leave on unmount, meeting switch, persona switch, or demo reset.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void cleanupSession();
    };
  }, [cleanupSession]);

  useEffect(() => {
    autoJoiningRef.current = false;
    sawRejectedRef.current = false;
    setErrorMessage(null);
    setRefused(null);
    setPhase('idle');
    void cleanupSession();
  }, [meeting?.id, sessionEpoch, cleanupSession]);

  // A refused join (409 meeting_ended) refreshes the detail before leaving `joining`, so a
  // cancelled event shows its own ended reason and never flashes Expired. A failed refresh ends
  // the wait at the first failure; it must not throw or retry. The phase goes back to idle: `joinRefused`
  // alone closes the page, so a moved event opens it again with nothing left to reset.
  const handleMeetingEnded = useCallback(
    async (targetMeetingId: string, beforeExpiresAt: string | null, requestEpoch: number) => {
      let fresh: MeetingDetail | null = null;
      try {
        fresh = await getMeeting(transport, targetMeetingId);
      } catch {
        fresh = null;
      }
      if (
        !mountedRef.current ||
        activeIdRef.current !== targetMeetingId ||
        epochRef.current !== requestEpoch
      ) {
        return;
      }
      void queryClient
        .invalidateQueries({ queryKey: meetingKeys.list(requestEpoch) })
        .catch(() => {});
      if (fresh) {
        queryClient.setQueryData(meetingKeys.detail(requestEpoch, targetMeetingId), fresh);
        const freshExpiresAt = fresh.expiresAt ?? null;
        // Only an answer that is open again (moved forward to upcoming or grace, or live) clears
        // the refusal. A null state after a cancel or delete is still a refusal.
        const movedForward =
          freshExpiresAt !== beforeExpiresAt &&
          fresh.status === 'idle' &&
          (fresh.scheduleState === 'upcoming' || fresh.scheduleState === 'grace');
        if (fresh.status === 'live' || movedForward) {
          setRefused(null);
          setPhase('idle');
        } else {
          setRefused({ meetingId: fresh.id, expiresAt: freshExpiresAt });
          setPhase('idle');
        }
        return;
      }
      setRefused({ meetingId: targetMeetingId, expiresAt: meetingRef.current?.expiresAt ?? null });
      setPhase('idle');
    },
    [transport, queryClient]
  );

  const connectWithJoin = useCallback(
    async (targetMeetingId: string, opts: { micOn: boolean; cameraOn: boolean }) => {
      const requestEpoch = epochRef.current;
      const joined = await joinMeeting(transport, targetMeetingId);
      // A join from idle moves the meeting to live on the server and no frame announces it, so the
      // shared list cache would keep saying idle (a join to a live meeting leaves the status as is).
      // Refresh it even when this session was abandoned meanwhile; only a new epoch (a persona
      // switch or a demo reset) makes the old key irrelevant.
      if (epochRef.current === requestEpoch) {
        void queryClient.invalidateQueries({ queryKey: meetingKeys.list(requestEpoch) });
      }
      if (
        !mountedRef.current ||
        activeIdRef.current !== targetMeetingId ||
        epochRef.current !== requestEpoch
      ) {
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
        // Presence hints name no user: the receiver maps the sender identity through the latest
        // detail roster. No filter on pending or waiting (the server already refused a join token
        // to anyone not admitted), but rejected rows are dropped: a kicked client may still hold
        // a token and announce itself.
        resolveParticipant: (identity) => participantUserIdForIdentity(meetingRef.current, identity),
      });
      if (
        !mountedRef.current ||
        activeIdRef.current !== targetMeetingId ||
        epochRef.current !== requestEpoch
      ) {
        await nextSession.leave().catch(() => {});
        return;
      }
      await cleanupSession();
      sessionRef.current = nextSession;
      setSession(nextSession);
      setSnapshot(nextSession.getSnapshot());
      unsubRef.current = nextSession.subscribe(() => {
        if (!mountedRef.current || sessionRef.current !== nextSession) return;
        const nextSnap = nextSession.getSnapshot();
        setSnapshot(nextSnap);
        if (nextSnap.disconnectReason) {
          const outcome = disconnectOutcome(nextSnap.disconnectReason);
          setPhase(outcome.phase);
          if (outcome.message) setErrorMessage(outcome.message);
          void cleanupSession();
        }
      });
      setPhase('connected');
      const notice = joinNotice(opts, nextSession.getSnapshot().participants);
      if (notice) setErrorMessage(notice);
    },
    [transport, mediaAdapter, currentUserId, queryClient, cleanupSession]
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
      setPhase('joining');
      try {
        await connectWithJoin(meeting.id, prefs);
      } catch (err) {
        if (!mountedRef.current) return;
        if (isApiError(err) && err.code === 'meeting_ended') {
          if (activeIdRef.current === meeting.id && epochRef.current === requestEpoch) {
            await handleMeetingEnded(meeting.id, beforeExpiresAt, requestEpoch);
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
      }
    },
    [meeting, connectWithJoin, handleMeetingEnded]
  );

  const leave = useCallback(async () => {
    autoJoiningRef.current = false;
    setErrorMessage(null);
    setPhase('idle');
    await cleanupSession();
  }, [cleanupSession]);

  const resetPhase = useCallback(() => {
    setErrorMessage(null);
    setPhase('idle');
  }, []);

  // React to lobby admission, rejection, or meeting end while in the waiting view.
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
      autoJoiningRef.current = true;
      const targetId = meeting.id;
      const beforeExpiresAt = meeting.expiresAt ?? null;
      const requestEpoch = epochRef.current;
      void connectWithJoin(targetId, joinPrefsRef.current)
        .catch(async (err) => {
          if (!mountedRef.current || activeIdRef.current !== targetId) return;
          if (isApiError(err) && err.code === 'meeting_ended') {
            if (epochRef.current === requestEpoch) {
              await handleMeetingEnded(targetId, beforeExpiresAt, requestEpoch);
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
        })
        .finally(() => {
          autoJoiningRef.current = false;
        });
    }
  }, [phase, meeting, currentUserId, connectWithJoin, handleMeetingEnded]);

  return {
    phase,
    session,
    snapshot,
    errorMessage,
    joinRefused,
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
