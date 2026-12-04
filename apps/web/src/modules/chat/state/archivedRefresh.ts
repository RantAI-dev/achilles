import type { QueryClient } from '@tanstack/react-query';
import { isApiError } from '../../../api/errors';
import { chatKeys } from '../../../api/queries/chatKeys';

/**
 * A write refused with `409 conversation_archived` means the cached archive state is stale. The list
 * carries `archivedAt` for every group, so refetching it brings the archived banner in.
 */
export function refreshIfArchived(err: unknown, queryClient: QueryClient, epoch: number): void {
  if (!isApiError(err, 'conversation_archived')) return;
  void queryClient.invalidateQueries({ queryKey: chatKeys.conversations(epoch) });
}
