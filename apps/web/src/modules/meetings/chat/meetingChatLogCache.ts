import type { QueryClient } from '@tanstack/react-query';
import type { MeetingMessage } from '../../../api/clients/meetings';
import { meetingQueryClient } from '../../../api/queries/meetingKeys';
import { registerStoreReset } from '../../../store/resetRegistry';
import { emptyMessageLog } from '../../chat/state/messageLog';
import type { MeetingMessageLog, MeetingPendingMessage } from './meetingChatSendQueue';

export const meetingChatKey = (epoch: number, meetingId: string) =>
  ['meeting-chat', epoch, meetingId] as const;

export const EMPTY_MEETING_LOG: MeetingMessageLog =
  emptyMessageLog<MeetingMessage, MeetingPendingMessage>();

let storeResetGen = 0;
const trackedClients = new Set<WeakRef<QueryClient>>();
const seenClients = new WeakSet<QueryClient>();
const resetListeners = new Set<() => void>();

registerStoreReset(() => {
  storeResetGen += 1;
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
  subscribeCacheEvents(notify: () => void): () => void;
}

export function createMeetingChatLogCache(deps: {
  queryClient: QueryClient;
  epoch: number;
  meetingId: string;
}): MeetingChatLogCache {
  const { queryClient, epoch, meetingId } = deps;
  const queryKey = meetingChatKey(epoch, meetingId);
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

  return { isReset, getLog, updateLog, dropConfirmed, subscribeCacheEvents };
}
