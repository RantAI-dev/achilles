import { triggerFileDownload } from '../../../api/clients/fileDownload';
import { getAssetDownload } from '../../../api/clients/workspaceFiles';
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
