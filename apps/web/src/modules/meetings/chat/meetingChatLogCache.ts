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

registerStoreReset(() => {
  meetingQueryClient.removeQueries({ predicate: (q) => q.queryKey[0] === 'meeting-chat' });
});

export interface MeetingChatLogCache {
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

  // The log is written with setQueryData and has no query observer; the default gcTime would
  // collect it five minutes after the last write while the meeting is still open.
  queryClient.setQueryDefaults(['meeting-chat'], { gcTime: Infinity });

  function getLog(): MeetingMessageLog | undefined {
    return queryClient.getQueryData<MeetingMessageLog>(queryKey);
  }

  function updateLog(updater: (prev: MeetingMessageLog) => MeetingMessageLog): MeetingMessageLog {
    const current = getLog() ?? EMPTY_MEETING_LOG;
    const next = updater(current);
    queryClient.setQueryData<MeetingMessageLog>(queryKey, next);
    return next;
  }

  function dropConfirmed(): void {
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
      if (
        event.query.queryKey[0] === 'meeting-chat' &&
        event.query.queryKey[1] === epoch &&
        event.query.queryKey[2] === meetingId
      ) {
        notify();
      }
    });
  }

  return { getLog, updateLog, dropConfirmed, subscribeCacheEvents };
}
