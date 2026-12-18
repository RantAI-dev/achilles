import { useCallback } from 'react';
import { isApiError, isRefused } from '../../../api/errors';
import { useWorkspaceQueryClient, workspaceKeys } from '../../../api/queries/workspaceKeys';
import { triggerFileDownload } from '../../../api/clients/fileDownload';
import {
  getAssetDownload,
  getShareLinkDownload,
  type DownloadDisposition,
  type FileDownloadResponse,
} from '../../../api/clients/workspaceFiles';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';

/**
 * Downloads one Drive file: reads the presigned JSON answer, then triggers the URL ourselves.
 * The saved Blob is typed by the shared trigger, never by the server's content type.
 */
export function useAssetDownload(onError: (err: unknown) => void): (asset: { id: string }) => void {
  const transport = useFeatureTransport('workspace');
  const external = useRuntime().router.external('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  return (asset) => {
    void (async () => {
      try {
        const target = await getAssetDownload(transport, asset.id, {
          variant: 'file',
          disposition: 'attachment',
        });
        await triggerFileDownload(external, target.url, target.filename);
      } catch (err) {
        // A refused mint may mean access was lost: the file's read decides (a refused re-read
        // closes it when it is the open file); the failure itself still reaches `onError`.
        if (isRefused(err)) {
          void queryClient.invalidateQueries({ queryKey: workspaceKeys.asset(epoch, asset.id) });
        }
        onError(err);
      }
    })();
  };
}

/** Mints one presigned Drive-file URL in `disposition`, for the file view's Download and previews. */
export type MintFileDownload = (
  disposition: DownloadDisposition,
  signal?: AbortSignal,
) => Promise<FileDownloadResponse>;

/**
 * The minter behind an opened file view: the asset download route for a viewer of the file, or
 * the share-link download by link id when a link alone opened it (the asset route refuses a
 * viewer the link alone authorised; see resolve_viewer_download in files/download.rs).
 */
export function useMintFileDownload(assetId: string, shareLinkId: string | null): MintFileDownload {
  const transport = useFeatureTransport('workspace');
  return useCallback(
    (disposition, signal) =>
      shareLinkId !== null
        ? getShareLinkDownload(transport, { linkId: shareLinkId, variant: 'file', disposition }, signal)
        : getAssetDownload(transport, assetId, { variant: 'file', disposition }, signal),
    [transport, assetId, shareLinkId],
  );
}

/** Whether `err` is a share link that has ended: expired or revoked, worded by the error registry. */
export function isShareLinkEndError(err: unknown): boolean {
  return isApiError(err, 'share_link_expired') || isApiError(err, 'share_link_revoked');
}
