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
  settings: (epoch: number) => ['workspace', epoch, 'settings'] as const,
  assets: (epoch: number) => ['workspace', epoch, 'assets'] as const,
  assetList: (epoch: number, query: AssetListQuery) => ['workspace', epoch, 'assets', 'list', query] as const,
  /** One part of the Recent merge. It caches a single page, so it cannot share the list key above. */
  recentPart: (epoch: number, query: AssetListQuery) => ['workspace', epoch, 'assets', 'recent', query] as const,
  asset: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'detail', assetId] as const,
  grants: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'grants', assetId] as const,
  grantList: (epoch: number, assetId: string) => ['workspace', epoch, 'assets', 'grants', assetId, 'list'] as const,
};

export const workspaceQueryClient = createFallbackQueryClient('workspace');

export function useWorkspaceQueryClient(): QueryClient {
  return useFeatureQueryClient(workspaceQueryClient);
}

/** The retry of every read. A refusal, a bad request or an ended session stays so; a retry only keeps the loader up. */
export function retryWorkspaceRead(failures: number, error: unknown): boolean {
  return !isRefused(error) && !(isApiError(error) && [400, 401].includes(error.status)) && failures < 3;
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

/** One asset's grant writes refresh its grant list; leaving also refreshes through `invalidateAssetReads`. */
export function invalidateGrantReads(queryClient: QueryClient, epoch: number, assetId: string): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.grants(epoch, assetId) });
}

export function invalidateSettingsReads(queryClient: QueryClient, epoch: number): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: workspaceKeys.settings(epoch) });
}
