import type { DemoStore } from './store';
import { starKey } from './workspaceStore';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The setup the workspace contract suites do behind the API, for the demo target (tests/contract/
 * workspace-fixtures.ts). Each method writes the demo store the way the server's SQL writes its tables.
 */
export function createWorkspaceContractHook(store: DemoStore) {
  const ws = store.workspace;
  return {
    /** The demo derives every org's access from memberships when it reads, so there is nothing to sync. */
    syncOrgTuples(_orgId: string): void {},
    /** Sets the trash pair; like the SQL, it leaves updatedAt alone. */
    trashAsset(assetId: string): void {
      const asset = ws.assets.get(assetId);
      if (!asset) throw new Error(`no asset ${assetId} to trash`);
      const now = Date.now();
      asset.trashedAt = new Date(now).toISOString();
      asset.purgeAt = new Date(now + THIRTY_DAYS_MS).toISOString();
    },
    starAssetBehindApi(orgId: string, userId: string, assetId: string): void {
      ws.stars.add(starKey(orgId, userId, assetId));
    },
    setAssetsUpdatedAt(assetIds: string[], isoTime: string): void {
      for (const assetId of assetIds) {
        const asset = ws.assets.get(assetId);
        if (!asset) throw new Error(`no asset ${assetId} to date`);
        asset.updatedAt = isoTime;
      }
    },
    /** Share links are not on the demo transport until the sharing task; their suites run on the server only. */
    setShareLinkExpiresAt(linkId: string): never {
      throw new Error(`the demo transport has no share links yet (${linkId}); the sharing task moves them to the demo`);
    },
  };
}
