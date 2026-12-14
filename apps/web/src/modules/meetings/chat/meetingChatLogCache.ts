import type { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage } from '../../../api/clients/meetings';
import { meetingQueryClient } from '../../../api/queries/meetingKeys';
import { registerStoreReset } from '../../../store/resetRegistry';
import { emptyMessageLog } from '../../chat/state/messageLog';
import type { AdmissionState } from './meetingChatAccess';
import type { MeetingMessageLog, MeetingPendingMessage } from './meetingChatSendQueue';

export const meetingChatKey = (epoch: number, meetingId: string) =>
  ['meeting-chat', epoch, meetingId] as const;

export const EMPTY_MEETING_LOG: MeetingMessageLog =
  emptyMessageLog<MeetingMessage, MeetingPendingMessage>();

interface MeetingChatMeta {
  accessGen: number;
  hasRecorded: boolean;
  admission?: AdmissionState;
  sessionKey?: string;
}

interface ActiveEngineHandlers {
  ensureCatchUp: () => Promise<void>;
  onNotFound: () => void;
}

let storeResetGen = 0;
const trackedClients = new Set<WeakRef<QueryClient>>();
const seenClients = new WeakSet<QueryClient>();
const resetListeners = new Set<() => void>();
const metaByMeeting = new Map<string, MeetingChatMeta>();
const activeEngineByMeeting = new Map<string, ActiveEngineHandlers>();

registerStoreReset(() => {
  storeResetGen += 1;
  metaByMeeting.clear();
  activeEngineByMeeting.clear();
  meetingQueryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'meeting-chat' });
  for (const ref of trackedClients) {
    const client = ref.deref();
    if (client) {
      client.removeQueries({ predicate: (q) => q.queryKey[0] === 'meeting-chat' });
      seenClients.delete(client);
    }
  }
  trackedClients.clear();
  for (const listener of [...resetListeners]) {
    listener();
  }
});

// The reset callback raises this before notifying, so listeners read the new value.
export function getMeetingChatResetGen(): number {
  return storeResetGen;
}

export function subscribeMeetingChatReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

export interface MeetingChatLogCache {
  isReset(): boolean;
  getLog(): MeetingMessageLog | undefined;
  updateLog(updater: (prev: MeetingMessageLog) => MeetingMessageLog): MeetingMessageLog;
  dropConfirmed(): void;
  dropAll(): void;
  getAccessGen(): number;
  bumpAccessGen(): number;
  getRecordedMeta(): { hasRecorded: boolean; admission?: AdmissionState; sessionKey?: string };
  recordMeta(admission: AdmissionState | undefined, sessionKey: string): void;
  registerActiveEngine(handlers: ActiveEngineHandlers): () => void;
  requestActiveCatchUp(): Promise<void>;
  notifyActiveNotFound(): boolean;
  subscribeCacheEvents(notify: () => void): () => void;
}

export function createMeetingChatLogCache(deps: {
  queryClient: QueryClient;
  epoch: number;
  meetingId: string;
}): MeetingChatLogCache {
  const { queryClient, epoch, meetingId } = deps;
  const queryKey = meetingChatKey(epoch, meetingId);
  const metaKey = `${epoch}:${meetingId}`;
  const cacheResetGen = storeResetGen;

  if (!seenClients.has(queryClient)) {
    seenClients.add(queryClient);
    trackedClients.add(new WeakRef(queryClient));
  }

  // The log is written with setQueryData and has no query observer; the default gcTime would
  // collect it five minutes after the last write while the meeting is still open.
  queryClient.setQueryDefaults(['meeting-chat'], { gcTime: Infinity });

  function isReset(): boolean {
    return cacheResetGen !== storeResetGen;
  }

  function getOrCreateMeta(): MeetingChatMeta {
    let meta = metaByMeeting.get(metaKey);
    if (!meta) {
      meta = { accessGen: 0, hasRecorded: false };
      metaByMeeting.set(metaKey, meta);
    }
    return meta;
  }

  function getLog(): MeetingMessageLog | undefined {
    if (isReset()) return undefined;
    return queryClient.getQueryData<MeetingMessageLog>(queryKey);
  }

  function updateLog(updater: (prev: MeetingMessageLog) => MeetingMessageLog): MeetingMessageLog {
    if (isReset()) return EMPTY_MEETING_LOG;
    const current = getLog() ?? EMPTY_MEETING_LOG;
    const next = updater(current);
    queryClient.setQueryData<MeetingMessageLog>(queryKey, next);
    return next;
  }

  function dropConfirmed(): void {
    if (isReset()) return;
    updateLog((prev) => ({
      ...prev,
      messages: [],
      loadedSeq: 0,
      olderCursor: null,
      hasOlder: false,
      loaded: false,
    }));
  }

  function dropAll(): void {
    if (isReset()) return;
    updateLog(() => EMPTY_MEETING_LOG);
  }

  function getAccessGen(): number {
    if (isReset()) return -1;
    return metaByMeeting.get(metaKey)?.accessGen ?? 0;
  }

  function bumpAccessGen(): number {
    if (isReset()) return -1;
    const meta = getOrCreateMeta();
    meta.accessGen += 1;
    return meta.accessGen;
  }

  function getRecordedMeta(): { hasRecorded: boolean; admission?: AdmissionState; sessionKey?: string } {
    if (isReset()) return { hasRecorded: false };
    const meta = metaByMeeting.get(metaKey);
    if (!meta || !meta.hasRecorded) return { hasRecorded: false };
    return { hasRecorded: true, admission: meta.admission, sessionKey: meta.sessionKey };
  }

  function recordMeta(admission: AdmissionState | undefined, sessionKey: string): void {
    if (isReset()) return;
    const meta = getOrCreateMeta();
    meta.hasRecorded = true;
    meta.admission = admission;
    meta.sessionKey = sessionKey;
  }

  function registerActiveEngine(handlers: ActiveEngineHandlers): () => void {
    if (isReset()) return () => {};
    activeEngineByMeeting.set(metaKey, handlers);
    return () => {
      if (activeEngineByMeeting.get(metaKey) === handlers) {
        activeEngineByMeeting.delete(metaKey);
      }
    };
  }

  function requestActiveCatchUp(): Promise<void> {
    if (isReset()) return Promise.resolve();
    const active = activeEngineByMeeting.get(metaKey);
    return active ? active.ensureCatchUp() : Promise.resolve();
  }

  function notifyActiveNotFound(): boolean {
    if (isReset()) return false;
    const active = activeEngineByMeeting.get(metaKey);
    if (!active) return false;
    active.onNotFound();
    return true;
  }

  function subscribeCacheEvents(notify: () => void): () => void {
    return queryClient.getQueryCache().subscribe((event) => {
      if (isReset()) return;
      if (
        event.query.queryKey[0] === 'meeting-chat' &&
        event.query.queryKey[1] === epoch &&
        event.query.queryKey[2] === meetingId
      ) {
        notify();
      }
    });
  }

  return {
    isReset,
    getLog,
    updateLog,
    dropConfirmed,
    dropAll,
    getAccessGen,
    bumpAccessGen,
    getRecordedMeta,
    recordMeta,
    registerActiveEngine,
    requestActiveCatchUp,
    notifyActiveNotFound,
    subscribeCacheEvents,
  };
}
