import type { QueryClient } from '@tanstack/react-query';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { MessageLog } from './messageLog';

/**
 * Drops the failed sends of one uploaded file from a room's log. A caller that offers its own way
 * to try again (the voice outbox in a thread) uses it so the room shows no second Retry for the
 * same sound: one press on each would send it twice.
 */
export function discardFailedSends(queryClient: QueryClient, epoch: number, id: string, blobId: string): void {
  const key = chatKeys.messages(epoch, id);
  const log = queryClient.getQueryData<MessageLog>(key);
  const kept = log?.pending.filter((p) => !(p.status === 'failed' && p.attachmentIds.includes(blobId)));
  if (log && kept && kept.length !== log.pending.length) queryClient.setQueryData<MessageLog>(key, { ...log, pending: kept });
}
