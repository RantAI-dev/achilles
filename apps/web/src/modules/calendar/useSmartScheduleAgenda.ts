import { useCallback } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../api/RuntimeProvider';
import { listAssetsPage, listSpaces } from '../../api/clients/workspace';
import {
  mergeNewestFirst,
  RECENT_PER_PART,
  RECENT_SPACES,
  recentParts,
} from '../../api/queries/useRecentWorkspaceAssets';
import {
  useWorkspaceQueryClient,
  workspaceKeys,
  workspaceReadRetry,
} from '../../api/queries/workspaceKeys';

/** What one agenda read for Smart Schedule found. `error` is never conflated with `empty`. */
export type SmartAgendaResult =
  | { status: 'ok'; agendaDocId: string }
  | { status: 'empty' }
  | { status: 'error' }
  | { status: 'off' };

/**
 * Smart Schedule's agenda, asked for only on the click, reading the same Recent parts the
 * workspace hook merges (My Drive, Shared with Me, each Space — first page of docs,
 * newest first). Spaces are asked once per click; every part fetch is awaited for real,
 * so a second click after a newer doc appeared sends that doc. A part that fails does
 * not hide the rest: with no doc at all, a failure is `error`, never `empty`.
 */
export function useSmartScheduleAgenda() {
  const { canAccess } = useAccess();
  const queryClient = useWorkspaceQueryClient();
  const transport = useFeatureTransport('workspace');
  const epoch = useSessionEpoch();

  const load = useCallback(async (): Promise<SmartAgendaResult> => {
    if (!canAccess('workspace')) return { status: 'off' };
    let spaces;
    try {
      spaces = await queryClient.fetchQuery({
        queryKey: workspaceKeys.spaces(epoch),
        queryFn: ({ signal }) => listSpaces(transport, signal),
      });
    } catch {
      return { status: 'error' };
    }
    const parts = recentParts(
      { kind: ['doc'] },
      spaces.slice(0, RECENT_SPACES).map((space) => space.id)
    );
    const settled = await Promise.allSettled(
      parts.map((part) =>
        queryClient.fetchQuery({
          queryKey: workspaceKeys.recentPart(epoch, part),
          queryFn: ({ signal }) => listAssetsPage(transport, part, null, RECENT_PER_PART, signal),
          retry: workspaceReadRetry(queryClient),
        })
      )
    );
    const anyRejected = settled.some((result) => result.status === 'rejected');
    const merged = mergeNewestFirst(
      settled.map((result) => (result.status === 'fulfilled' ? result.value : undefined))
    );
    const first = merged[0];
    if (first) return { status: 'ok', agendaDocId: first.id };
    return anyRejected ? { status: 'error' } : { status: 'empty' };
  }, [canAccess, epoch, queryClient, transport]);

  return load;
}
