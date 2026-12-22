import type { QueryClient } from '@tanstack/react-query';
import type { AssetListQuery } from '../clients/workspace';
import { isApiError, isRefused } from '../errors';
import { createFallbackQueryClient, useFeatureQueryClient } from './queryClients';

/**
 * Workspace query keys. The session epoch isolates one persona's Spaces and assets from the next.
 * Every asset list and asset detail sits under `assets`, so one prefix refreshes all of them.
 */
export const workspaceKeys = {
  all: (epoch: number) => ['workspace', epoch] as const,
  spaces: (epoch: number) => ['workspace', epoch, 'spaces'] as const,
  space: (epoch: number, spaceId: string) => ['workspace', epoch, 'spaces', 'detail', spaceId] as const,
  members: (epoch: number, spaceId: string) => ['workspace', epoch, 'spaces', 'members', spaceId] as const,
  recovery: (epoch: number) => ['workspace', epoch, 'spaces', 'recovery'] as const,
  settings: (epoch: number) => ['workspace', epoch, 'settings'] as const,
  assets: (epoch: number) => ['workspace', epoch, 'assets'] as const,
  assetList: (epoch: number, query: AssetListQuery) => ['workspace', epoch, 'assets', 'list', query] as const,
  /** One part of the Recent merge. It caches a single page, so it cannot share the list key above. */
  recentPart: (epoch: number, query: AssetListQuery) => ['workspace', epoch, 'assets', 'recent', query] as const,
  asset: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'detail', assetId] as const,
  grants: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'grants', assetId] as const,
  grantList: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'grants', assetId, 'list'] as const,
  shareLinks: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'share-links', assetId] as const,
  shareLinkList: (epoch: number, assetId: string) =>
    ['workspace', epoch, 'assets', 'share-links', assetId, 'list'] as const,
  /** One signed inline URL of a file's version through one link (none when a viewer opened it). Outside `assets`, so a write does not re-mint it. The variant segment keeps a thumbnail URL from colliding with the full-size one. */
  fileUrl: (
    epoch: number,
    assetId: string,
    versionId: string | null,
    shareLinkId: string | null,
    disposition: string = 'inline',
    variant: string = 'file'
  ) => ['workspace', epoch, 'file-urls', assetId, versionId ?? '', shareLinkId ?? '', disposition, variant] as const,
  /** The prefix every signed inline URL sits under, so a purge can drop a file's cached URLs. */
  fileUrls: (epoch: number) => ['workspace', epoch, 'file-urls'] as const,
  /** The org storage figures behind the quota bar. Outside `assets`, so Trash writes name it explicitly. */
  storage: (epoch: number) => ['workspace', epoch, 'storage'] as const,
};

export const workspaceQueryClient = createFallbackQueryClient('workspace');

export function useWorkspaceQueryClient(): QueryClient {
  return useFeatureQueryClient(workspaceQueryClient);
}

/** A refusal, a bad request or an ended session stays so; a retry only keeps the loader up. */
function retryUnlessRefused(failures: number, error: unknown): boolean {
  return !isRefused(error) && !(isApiError(error) && [400, 401].includes(error.status)) && failures < 3;
}

/** The retry of every Workspace read. A client with its own rule, such as the fallback's "never", keeps it. */
export function workspaceReadRetry(queryClient: QueryClient) {
  return queryClient.getDefaultOptions().queries?.retry ?? retryUnlessRefused;
}

/**
 * Space writes change the Space reads (the list, each Space, its members) and the asset reads,
 * because an asset shows its Space only to viewers of that Space.
 */
export function invalidateSpaceReads(queryClient: QueryClient, epoch: number): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: workspaceKeys.spaces(epoch) }),
    queryClient.invalidateQueries({ queryKey: workspaceKeys.assets(epoch) }),
  ]).then(() => undefined);
}

export function invalidateAssetReads(queryClient: QueryClient, epoch: number): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.assets(epoch) });
}

/**
 * The `onError` of a sharing write. A refusal means that the rights on screen are old, so the file and its
 * lists are read again. It does not wait: the message of the refusal shows at once.
 */
export function rereadWhenRefused(queryClient: QueryClient, epoch: number): (error: unknown) => void {
  return (error) => {
    if (isRefused(error)) void invalidateAssetReads(queryClient, epoch);
  };
}

/** One asset's grant writes refresh its grant list; leaving also refreshes through `invalidateAssetReads`. */
export function invalidateGrantReads(queryClient: QueryClient, epoch: number, assetId: string): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.grants(epoch, assetId) });
}

/** One asset's share-link writes refresh its link list. */
export function invalidateShareLinkReads(queryClient: QueryClient, epoch: number, assetId: string): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.shareLinks(epoch, assetId) });
}

export function invalidateSettingsReads(queryClient: QueryClient, epoch: number): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.settings(epoch) });
}

export function invalidateStorageReads(queryClient: QueryClient, epoch: number): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.storage(epoch) });
}

/**
 * A Trash write moves an asset between lists and shifts bytes between the active and trash
 * partitions, so every asset read and the storage figures refresh. Purging one asset also drops
 * its cached signed inline URLs: the file is gone, and a cached URL must not outlive it.
 */
export function invalidateTrashReads(queryClient: QueryClient, epoch: number, purgedAssetId?: string): Promise<void> {
  if (purgedAssetId !== undefined) {
    queryClient.removeQueries({ queryKey: [...workspaceKeys.fileUrls(epoch), purgedAssetId] });
  }
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: workspaceKeys.assets(epoch) }),
    queryClient.invalidateQueries({ queryKey: workspaceKeys.storage(epoch) }),
  ]).then(() => undefined);
}

/** Empty Trash purges assets the caller may not know by id here, so every cached inline URL goes. */
export function invalidateEmptyTrashReads(queryClient: QueryClient, epoch: number): Promise<void> {
  queryClient.removeQueries({ queryKey: workspaceKeys.fileUrls(epoch) });
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: workspaceKeys.assets(epoch) }),
    queryClient.invalidateQueries({ queryKey: workspaceKeys.storage(epoch) }),
  ]).then(() => undefined);
}
