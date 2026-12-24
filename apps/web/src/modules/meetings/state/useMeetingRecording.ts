import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MeetingRecordingResponse } from '../../../api/clients/meetingRecordings';
import type { MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { useStartRecording, useStopRecording } from '../../../api/queries/useMeetingRecordings';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { resolveDetailFetchedStamp, type PropDetailTracker } from './recordingConsentFlow';
import {
  beginHostRecordingStart,
  cancelHostRecordingStart,
  completeHostRecordingStart,
  formatUnexpectedRecordingEnd,
  getEffectiveActiveRecording,
  getLatestUnexpectedRecordingEnd,
  getRecordingStateVersion,
  nextRecordingClockSeq,
  recordRecordingChange,
  subscribeRecordingState,
  type EffectiveActiveRecording,
} from './recordingState';
import { noteHostStart } from './recordingConsentSend';

export interface UseMeetingRecordingOptions {
  meeting: MeetingDetail | undefined;
  snapshot: MediaSessionSnapshot | null;
  isHost: boolean;
  onUnexpectedEnd?: (message: string) => void;
}

export interface MeetingRecordingControlState {
  effectiveRecording: EffectiveActiveRecording;
  isStarting: boolean;
  isStopping: boolean;
  startRecording: () => Promise<MeetingRecordingResponse | null>;
  stopRecording: () => Promise<MeetingRecordingResponse | null>;
  unexpectedEndNotice: string | null;
}

export function useMeetingRecording({
  meeting,
  snapshot,
  isHost,
  onUnexpectedEnd,
}: UseMeetingRecordingOptions): MeetingRecordingControlState {
  const sessionEpoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  useSyncExternalStore(subscribeRecordingState, getRecordingStateVersion);

  const startMutation = useStartRecording();
  const stopMutation = useStopRecording();

  const epochRef = useRef(sessionEpoch);
  epochRef.current = sessionEpoch;
  const connectionIdRef = useRef(snapshot?.connectionId);
  connectionIdRef.current = snapshot?.connectionId;
  // Without a media session the host has joined nothing to agree on, and is asked like everybody else.
  const inRoomRef = useRef(Boolean(snapshot));
  inRoomRef.current = Boolean(snapshot);
  const onUnexpectedEndRef = useRef(onUnexpectedEnd);
  onUnexpectedEndRef.current = onUnexpectedEnd;

  const livekitStartedAtRef = useRef<{ key: string; startedAt: string; atMs: number; seq: number } | null>(null);
  const notifiedUnexpectedRef = useRef<Set<string>>(new Set());
  const propDetailRef = useRef<PropDetailTracker<MeetingDetail>>({
    key: '',
    meeting: undefined,
    stamp: null,
  });

  const meetingKey = meeting ? `${sessionEpoch}:${meeting.id}` : '';
  const livekitRecording = Boolean(snapshot?.isRecording) && meeting?.kind !== 'call';

  if (livekitRecording && meetingKey) {
    if (livekitStartedAtRef.current?.key !== meetingKey) {
      // Stamp the rise on the shared recording clock so reconcile can tell a server
      // answer received after the rise from one the flag simply lagged behind.
      const atMs = Date.now();
      livekitStartedAtRef.current = {
        key: meetingKey,
        startedAt: new Date(atMs).toISOString(),
        atMs,
        seq: nextRecordingClockSeq(),
      };
    }
  } else {
    livekitStartedAtRef.current = null;
  }

  const detailFetched = resolveDetailFetchedStamp(
    queryClient,
    sessionEpoch,
    meeting,
    propDetailRef.current
  );
  const effectiveRecording = getEffectiveActiveRecording(
    meeting,
    sessionEpoch,
    livekitRecording,
    livekitStartedAtRef.current?.startedAt ?? null,
    detailFetched,
    livekitStartedAtRef.current
      ? { atMs: livekitStartedAtRef.current.atMs, seq: livekitStartedAtRef.current.seq }
      : null
  );

  const unexpectedEntry =
    meeting && meeting.kind !== 'call'
      ? getLatestUnexpectedRecordingEnd(sessionEpoch, meeting.id)
      : null;

  const unexpectedEndNotice =
    meeting &&
    meeting.kind !== 'call' &&
    isHost &&
    meeting.status === 'live' &&
    unexpectedEntry
      ? formatUnexpectedRecordingEnd(unexpectedEntry.status, unexpectedEntry.endReason)
      : null;

  useEffect(() => {
    if (!unexpectedEndNotice || !meeting || !unexpectedEntry) return;
    const dedupeKey = `${sessionEpoch}:${meeting.id}:${unexpectedEntry.id}:${unexpectedEntry.endReason}`;
    if (notifiedUnexpectedRef.current.has(dedupeKey)) return;
    notifiedUnexpectedRef.current.add(dedupeKey);
    onUnexpectedEndRef.current?.(unexpectedEndNotice);
  }, [unexpectedEndNotice, meeting, unexpectedEntry, sessionEpoch]);

  const startRecording = useCallback(async (): Promise<MeetingRecordingResponse | null> => {
    if (!meeting || meeting.kind === 'call') return null;
    const requestEpoch = epochRef.current;
    const startGen = beginHostRecordingStart(meeting.id);
    try {
      const connectionId = connectionIdRef.current;
      const rec = await startMutation.mutateAsync({ meetingId: meeting.id, connectionId });
      if (epochRef.current !== requestEpoch) {
        cancelHostRecordingStart(meeting.id, startGen);
        return null;
      }
      // Before the consent mark, so the Stay the server stored with this call is not sent again.
      if (connectionId) noteHostStart(rec.id, connectionId);
      completeHostRecordingStart(meeting.id, inRoomRef.current ? rec.id : '', startGen);
      recordRecordingChange(requestEpoch, {
        meetingId: meeting.id,
        recordingId: rec.id,
        sessionNumber: rec.sessionNumber,
        status: rec.status,
        startedBy: rec.startedBy,
        startedAt: rec.startedAt,
        endedAt: rec.endedAt,
        endReason: rec.endReason,
        updatedAt: rec.updatedAt,
      });
      return rec;
    } catch (err) {
      cancelHostRecordingStart(meeting.id, startGen);
      throw err;
    }
  }, [meeting, startMutation]);

  const stopRecording = useCallback(async (): Promise<MeetingRecordingResponse | null> => {
    const recordingId = effectiveRecording.recordingId;
    if (!meeting || meeting.kind === 'call' || !recordingId) return null;
    const rec = await stopMutation.mutateAsync({ meetingId: meeting.id, recordingId });
    recordRecordingChange(sessionEpoch, {
      meetingId: meeting.id,
      recordingId: rec.id,
      sessionNumber: rec.sessionNumber,
      status: rec.status,
      startedBy: rec.startedBy,
      startedAt: rec.startedAt,
      endedAt: rec.endedAt,
      endReason: rec.endReason,
      updatedAt: rec.updatedAt,
    });
    return rec;
  }, [meeting, effectiveRecording.recordingId, stopMutation, sessionEpoch]);

  return {
    effectiveRecording,
    isStarting: startMutation.isPending,
    isStopping: stopMutation.isPending,
    startRecording,
    stopRecording,
    unexpectedEndNotice,
  };
}
