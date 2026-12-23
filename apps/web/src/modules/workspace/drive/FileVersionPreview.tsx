import type { RenderVersionPreview } from '../../../components/version-history/file/FileVersionPreviewPane';
import { FilePreview } from './FilePreview';

/** Draws one version of a file with the viewers an open Drive file has. */
export function renderDriveFileVersion(assetId: string): RenderVersionPreview {
  return (version, { mint, download }) => (
    <FilePreview
      contentType={version.contentType}
      filename={version.filename}
      sizeBytes={version.sizeBytes}
      fileKey={{ assetId, versionId: version.id, shareLinkId: null }}
      mint={mint}
      onDownload={download}
      // No link opens a history, so none can end.
      onLinkEnd={() => {}}
    />
  );
}
