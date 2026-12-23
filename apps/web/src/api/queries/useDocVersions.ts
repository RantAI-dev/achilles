import { useInfiniteQuery, useMutation, useQuery, type InfiniteData } from '@tanstack/react-query';
import { useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import {
  listDocumentVersions,
  nameLiveVersion,
  readVersionState,
  renameVersion,
  restoreVersion,
  type DocumentVersion,
  type DocumentVersionPage,
  type RestoredDocumentVersion,
} from '../clients/docVersions';
import { docVersionKeys } from './docVersionKeys';
import { useWorkspaceQueryClient, workspaceReadRetry } from './workspaceKeys';

export const VERSION_PAGE_SIZE = 50;

/** How long a version's content stays once nothing shows it. */
const STATE_GC_MS = 30_000;

export function versionRows(data: InfiniteData<DocumentVersionPage> | undefined): DocumentVersion[] {
  return data?.pages.flatMap((page) => page.data) ?? [];
}

/** Reads the rows the cache holds now, for a caller that just waited on a write. */
export function useVersionSnapshot(assetId: string): () => DocumentVersion[] {
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  return () =>
    versionRows(queryClient.getQueryData<InfiniteData<DocumentVersionPage>>(docVersionKeys.list(epoch, assetId)));
}

/** The history of one document, newest first. Nothing is kept after it closes, so each opening reads it. */
export function useDocVersionList(assetId: string) {
  const transport = useFeatureTransport('docs.versions');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useInfiniteQuery(
    {
      queryKey: docVersionKeys.list(epoch, assetId),
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        listDocumentVersions(transport, assetId, { cursor: pageParam, limit: VERSION_PAGE_SIZE }, signal),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      retry: workspaceReadRetry(queryClient),
      // Offline is a failure to show, not a read to hold back.
      networkMode: 'always',
      refetchOnWindowFocus: 'always',
      gcTime: 0,
    },
    queryClient,
  );
}

/** The content of one version. It never changes, so only a new choice of it can read it again. */
export function useDocVersionState(assetId: string, versionId: string | null) {
  const transport = useFeatureTransport('docs.versions');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return useQuery(
    {
      queryKey: docVersionKeys.state(epoch, assetId, versionId ?? ''),
      queryFn: ({ signal }) => readVersionState(transport, assetId, versionId!, signal),
      enabled: versionId !== null,
      retry: workspaceReadRetry(queryClient),
      networkMode: 'always',
      staleTime: Infinity,
      gcTime: STATE_GC_MS,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    queryClient,
  );
}

/** The list after a write. The write's own promise waits for it, so its caller sees the new rows. */
function useRereadList(assetId: string) {
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  return () => queryClient.invalidateQueries({ queryKey: docVersionKeys.list(epoch, assetId) });
}

export function useNameLiveVersion(assetId: string) {
  const transport = useFeatureTransport('docs.versions');
  const reread = useRereadList(assetId);
  return useMutation(
    {
      mutationFn: ({ name }: { name: string }) => nameLiveVersion(transport, assetId, name),
      onSuccess: reread,
      networkMode: 'always',
    },
    useWorkspaceQueryClient(),
  );
}

export function useRenameVersion(assetId: string) {
  const transport = useFeatureTransport('docs.versions');
  const reread = useRereadList(assetId);
  return useMutation(
    {
      mutationFn: ({ versionId, name }: { versionId: string; name: string }) =>
        renameVersion(transport, assetId, versionId, name),
      onSuccess: reread,
      networkMode: 'always',
    },
    useWorkspaceQueryClient(),
  );
}

/** `onRestored` runs even when the panel closed while the server was answering. */
export function useRestoreVersion(assetId: string, onRestored?: (restored: RestoredDocumentVersion) => void) {
  const transport = useFeatureTransport('docs.versions');
  const reread = useRereadList(assetId);
  return useMutation(
    {
      mutationFn: ({ versionId, generation }: { versionId: string; generation: number }) =>
        restoreVersion(transport, assetId, versionId, generation),
      onSuccess: (restored) => {
        onRestored?.(restored);
        return reread();
      },
      networkMode: 'always',
    },
    useWorkspaceQueryClient(),
  );
}
