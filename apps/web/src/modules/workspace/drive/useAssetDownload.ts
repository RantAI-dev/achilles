import { useCallback, useRef } from 'react';
import { isApiError } from '../../../api/errors';
import { triggerFileDownload } from '../../../api/clients/fileDownload';
import {
  getAssetDownload,
  getShareLinkDownload,
  type DownloadDisposition,
  type FileDownloadResponse,
} from '../../../api/clients/workspaceFiles';
import { useFeatureTransport, useRuntime } from '../../../api/RuntimeProvider';

/**
 * Downloads one Drive file: reads the presigned JSON answer, then triggers the URL ourselves.
 * The saved Blob is typed by the shared trigger, never by the server's content type.
 */
export function useAssetDownload(onError: (err: unknown) => void): (asset: { id: string }) => void {
  const transport = useFeatureTransport('workspace');
  const external = useRuntime().router.external('workspace');
  return (asset) => {
    void (async () => {
      try {
        const target = await getAssetDownload(transport, asset.id, {
          variant: 'file',
          disposition: 'attachment',
        });
        await triggerFileDownload(external, target.url, target.filename);
      } catch (err) {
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
  // The router builds a new transport object on every call, so the transport is read from a ref at
  // call time. `mint` then changes only with the file or the link, and the previews' effects keep it.
  const router = useRuntime().router;
  const routerRef = useRef(router);
  routerRef.current = router;
  return useCallback(
    (disposition, signal) => {
      const transport = routerRef.current.forFeature('workspace');
      return shareLinkId !== null
        ? getShareLinkDownload(transport, { linkId: shareLinkId, variant: 'file', disposition }, signal)
        : getAssetDownload(transport, assetId, { variant: 'file', disposition }, signal);
    },
    [assetId, shareLinkId],
  );
}

/** Whether `err` is a share link that has ended: expired or revoked, worded by the error registry. */
export function isShareLinkEndError(err: unknown): boolean {
  return isApiError(err, 'share_link_expired') || isApiError(err, 'share_link_revoked');
}
