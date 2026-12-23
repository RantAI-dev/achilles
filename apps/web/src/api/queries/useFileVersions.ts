import { useInfiniteQuery, useMutation, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import { listFileVersions, restoreFileVersion, setFileVersionPin } from '../clients/fileVersions';
import type { FileVersion, FileVersionPage, FileVersionResult } from '../clients/fileVersionTypes';
import { isApiError, isRefused } from '../errors';
import { fileVersionKeys } from './fileVersionKeys';
import {
  invalidateAssetReads,
  invalidateStorageReads,
  useWorkspaceQueryClient,
  workspaceReadRetry,
} from './workspaceKeys';

export const FILE_VERSION_PAGE_SIZE = 50;

export function fileVersionRows(data: InfiniteData<FileVersionPage> | undefined): FileVersion[] {
  return data?.pages.flatMap((page) => page.data) ?? [];
}

/** The history of one file, newest first. Nothing is kept after it closes, so each opening reads it. */
export function useFileVersionList(assetId: string) {
  const transport = useFeatureTransport('drive.versions');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useInfiniteQuery(
    {
      queryKey: fileVersionKeys.list(epoch, assetId),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        listFileVersions(transport, assetId, { cursor: pageParam, limit: FILE_VERSION_PAGE_SIZE }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: workspaceReadRetry(queryClient),
      // Offline is a failure to show, not a read to hold back.
      networkMode: 'always',
      // Nobody gets a live message about a new version: focus and reconnect are when it shows.
      refetchOnWindowFocus: 'always',
      refetchOnReconnect: 'always',
      gcTime: 0,
    },
    queryClient
  );
}

/** A write changes the history, the file's own facts, the lists that show them and the storage figures. */
function rereadAfterWrite(queryClient: QueryClient, epoch: number, assetId: string): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: fileVersionKeys.list(epoch, assetId) }),
    invalidateAssetReads(queryClient, epoch),
    invalidateStorageReads(queryClient, epoch),
  ]).then(() => undefined);
}

/** A refusal, a version that is gone or a file that moved on means the screen is old. */
function isStaleAnswer(error: unknown): boolean {
  return isRefused(error) || isApiError(error, 'conflict') || isApiError(error, 'asset_trashed');
}

function useVersionWrite<Variables, Result>(assetId: string, write: (variables: Variables) => Promise<Result>) {
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  return useMutation(
    {
      mutationFn: write,
      onSuccess: () => rereadAfterWrite(queryClient, epoch, assetId),
      // Not awaited: the message of the refusal shows at once.
      onError: (error: unknown) => {
        if (isStaleAnswer(error)) void rereadAfterWrite(queryClient, epoch, assetId);
      },
      networkMode: 'always',
    },
    queryClient
  );
}

export function useRestoreFileVersion(assetId: string) {
  const transport = useFeatureTransport('drive.versions');
  return useVersionWrite<{ versionId: string; expectedCurrentVersionId: string }, FileVersionResult>(
    assetId,
    ({ versionId, expectedCurrentVersionId }) =>
      restoreFileVersion(transport, assetId, versionId, expectedCurrentVersionId)
  );
}

export function usePinFileVersion(assetId: string) {
  const transport = useFeatureTransport('drive.versions');
  return useVersionWrite(assetId, ({ versionId, isPinned }: { versionId: string; isPinned: boolean }) =>
    setFileVersionPin(transport, assetId, versionId, isPinned)
  );
}
