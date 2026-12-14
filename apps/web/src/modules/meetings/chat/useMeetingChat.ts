import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import type { MeetingDetail, MeetingMessage } from '../../../api/clients/meetings';
import { meetingKeys, useMeetingQueryClient } from '../../../api/queries/meetingKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { noopWs } from '../../../api/ws';
import { NO_MEETING_CHAT_ACCESS, getMeetingChatAccess, type MeetingChatAccess } from './meetingChatAccess';
import { getMeetingChatResetGen, subscribeMeetingChatReset } from './meetingChatLogCache';
import {
  createMeetingChatSync,
  type AdmissionState,
  type MeetingChatLiveMessage,
  type MeetingChatSnapshot,
  type MeetingChatSync,
  type MeetingChatUnsent,
} from './meetingChatSync';

export type { MeetingChatUnsent };

export interface MeetingChat {
  status: 'off' | 'loading' | 'error' | 'ready';
  messages: readonly MeetingMessage[];
  unsent: readonly MeetingChatUnsent[];
  hasOlder: boolean;
  isLoadingOlder: boolean;
  olderFailed: boolean;
  lastLive: MeetingChatLiveMessage | null;
  access: MeetingChatAccess;
  send(body: string): void;
  retry(): void;
  remove(key: string): void;
  loadOlder(): void;
  reload(): void;
}

const EMPTY_MESSAGES: readonly MeetingMessage[] = [];
const EMPTY_UNSENT: readonly MeetingChatUnsent[] = [];
const NOOP = () => {};

const OFF_SNAPSHOT: MeetingChatSnapshot = {
  status: 'ready',
  log: {
    messages: [],
    loadedSeq: 0,
    olderCursor: null,
    hasOlder: false,
    pending: [],
    loaded: false,
  },
  unsent: EMPTY_UNSENT,
  isLoadingOlder: false,
  olderFailed: false,
  lastLive: null,
};

const OFF_SUBSCRIBE = () => NOOP;
const OFF_GET_SNAPSHOT = () => OFF_SNAPSHOT;

function getOwnAdmissionState(
  meeting: MeetingDetail | undefined,
  currentUserId: string
): AdmissionState {
  if (!meeting) return null;
  return meeting.participants.find((p) => p.userId === currentUserId)?.admissionState ?? null;
}

/** Session key for chat isolation: `live:<startedAt>` while live, else `not-live`. */
export function meetingSessionKey(
  meeting: Pick<MeetingDetail, 'status' | 'startedAt'> | undefined
): string {
  return meeting?.status === 'live' ? `live:${meeting.startedAt ?? ''}` : 'not-live';
}

/**
 * Owns the meeting chat log, sync engine, and sequential send queue for the open meeting.
 * Does nothing for calls or when meetings access is off.
 */
export function useMeetingChat(
  meeting: MeetingDetail | undefined,
  currentUserId: string
): MeetingChat {
  const runtime = useRuntime();
  const transport = useFeatureTransport('meetings');
  // The router hands out a fresh delegating wrapper on every call, and the wrapper routes per
  // request, so keeping the first one is safe — a new wrapper per render would rebuild the sync
  // engine (and reload the log) on every render.
  const transportRef = useRef(transport);
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useMeetingQueryClient();
  const ws = runtime.ws ?? noopWs;

  const activeMeeting =
    meeting && meeting.kind !== 'call' && canAccess('meetings') ? meeting : undefined;
  const meetingId = activeMeeting?.id ?? null;
  const admissionState = getOwnAdmissionState(activeMeeting, currentUserId);
  const sessionKey = meetingSessionKey(activeMeeting);
  const detailSignature = activeMeeting
    ? `${activeMeeting.updatedAt}:${activeMeeting.status}:${sessionKey}:${admissionState ?? 'none'}`
    : null;

  const access = useMemo(
    () =>
      activeMeeting
        ? getMeetingChatAccess(activeMeeting, currentUserId)
        : NO_MEETING_CHAT_ACCESS,
    [activeMeeting, currentUserId]
  );

  // A store reset kills engines made before it, so a new generation must build a fresh engine.
  const resetGen = useSyncExternalStore(
    subscribeMeetingChatReset,
    getMeetingChatResetGen,
    getMeetingChatResetGen
  );

  const sync = useMemo<MeetingChatSync | null>(() => {
    if (!meetingId) return null;
    return createMeetingChatSync({
      transport: transportRef.current,
      ws,
      queryClient,
      epoch,
      meetingId,
      selfUserId: currentUserId,
      onRefreshDetail: () => {
        void queryClient.invalidateQueries({ queryKey: meetingKeys.detail(epoch, meetingId) });
      },
    });
  }, [ws, queryClient, epoch, meetingId, currentUserId, resetGen]);

  const latestMetaRef = useRef({ admissionState, sessionKey, detailSignature });
  latestMetaRef.current = { admissionState, sessionKey, detailSignature };

  const startedMetaRef = useRef<{
    sync: MeetingChatSync;
    admissionState: AdmissionState;
    sessionKey: string;
    detailSignature: string | null;
  } | null>(null);

  useEffect(() => {
    if (!sync) {
      startedMetaRef.current = null;
      return;
    }
    const {
      admissionState: initialAdmission,
      sessionKey: initialSessionKey,
      detailSignature: initialSig,
    } = latestMetaRef.current;
    startedMetaRef.current = {
      sync,
      admissionState: initialAdmission,
      sessionKey: initialSessionKey,
      detailSignature: initialSig,
    };
    sync.start(initialAdmission, initialSessionKey);
    return () => {
      sync.stop();
      if (startedMetaRef.current?.sync === sync) {
        startedMetaRef.current = null;
      }
    };
  }, [sync]);

  useEffect(() => {
    if (!sync) return;
    const prev = startedMetaRef.current;
    if (!prev || prev.sync !== sync) return;

    if (prev.admissionState !== admissionState || prev.sessionKey !== sessionKey) {
      prev.admissionState = admissionState;
      prev.sessionKey = sessionKey;
      prev.detailSignature = detailSignature;
      sync.handleAdmissionChange(admissionState, sessionKey);
      return;
    }
    if (prev.detailSignature !== detailSignature) {
      prev.detailSignature = detailSignature;
      sync.recoverFrom404(admissionState, sessionKey);
    }
  }, [sync, admissionState, sessionKey, detailSignature]);

  const subscribe = useCallback(
    (listener: () => void) => (sync ? sync.subscribe(listener) : OFF_SUBSCRIBE()),
    [sync]
  );
  const getSnapshot = useCallback(
    () => (sync ? sync.getSnapshot() : OFF_GET_SNAPSHOT()),
    [sync]
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot);

  const send = useCallback((body: string) => sync?.send(body), [sync]);
  const retry = useCallback(() => sync?.retry(), [sync]);
  const remove = useCallback((key: string) => sync?.remove(key), [sync]);
  const loadOlder = useCallback(() => {
    void sync?.loadOlder();
  }, [sync]);
  const reload = useCallback(() => sync?.reload(), [sync]);

  if (!activeMeeting || !sync) {
    return {
      status: 'off',
      messages: EMPTY_MESSAGES,
      unsent: EMPTY_UNSENT,
      hasOlder: false,
      isLoadingOlder: false,
      olderFailed: false,
      lastLive: null,
      access: NO_MEETING_CHAT_ACCESS,
      send: NOOP,
      retry: NOOP,
      remove: NOOP,
      loadOlder: NOOP,
      reload: NOOP,
    };
  }

  return {
    status: snapshot.status,
    messages: access.canRead ? snapshot.log.messages : EMPTY_MESSAGES,
    unsent: snapshot.unsent,
    hasOlder: access.canRead ? snapshot.log.hasOlder : false,
    isLoadingOlder: snapshot.isLoadingOlder,
    olderFailed: snapshot.olderFailed,
    lastLive: access.canRead ? snapshot.lastLive : null,
    access,
    send,
    retry,
    remove,
    loadOlder,
    reload,
  };
}
