import React, { useEffect, useState } from 'react';
import { ArrowUpRight, Download } from 'lucide-react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { formatMutationError } from '../../../api/errors';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { leaveOverlay, usePhoneBack } from '../../../lib/usePhoneBack';
import { FilePreview } from '../../workspace/drive/FilePreview';
import { fileSummaryLabel } from '../../workspace/drive/driveCells';
import { useAssetDownload, useMintFileDownload } from '../../workspace/drive/useAssetDownload';

export interface FilePreviewDialogProps {
  asset: AssetResponse | null;
  onClose: () => void;
  onOpenInDrive: (assetId: string) => void;
}

const PreviewBody: React.FC<{
  asset: AssetResponse;
  onOpenInDrive: (assetId: string) => void;
  onClose: () => void;
}> = ({ asset, onOpenInDrive, onClose }) => {
  const [error, setError] = useState<string | null>(null);
  const mint = useMintFileDownload(asset.id, null);
  const download = useAssetDownload((caught) => setError(formatMutationError(caught)));

  useEffect(() => {
    setError(null);
  }, [asset.id]);

  const filename = asset.currentVersion?.filename ?? asset.title;
  const contentType = asset.currentVersion?.contentType ?? asset.fileSummary?.contentType ?? null;
  const sizeBytes = asset.currentVersion?.sizeBytes ?? asset.fileSummary?.sizeBytes ?? null;
  const versionId = asset.currentVersion?.id ?? asset.fileSummary?.currentVersionId ?? null;
  const meta = fileSummaryLabel(
    contentType || sizeBytes !== null
      ? {
          contentType: contentType ?? 'application/octet-stream',
          sizeBytes: sizeBytes ?? 0,
          currentVersionId: versionId ?? '',
          hasThumbnail: asset.fileSummary?.hasThumbnail ?? false,
        }
      : asset.fileSummary,
    filename,
  );

  return (
    <div className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{meta ?? 'Drive file'}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 max-md:h-11"
            onClick={() => {
              leaveOverlay(() => {
                onClose();
                onOpenInDrive(asset.id);
              });
            }}
          >
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            Open in Drive
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-8 max-md:h-11"
            onClick={() => {
              setError(null);
              download(asset);
            }}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Download
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
          {error}
        </p>
      )}

      <FilePreview
        contentType={contentType}
        filename={filename}
        sizeBytes={sizeBytes}
        fileKey={{ assetId: asset.id, versionId, shareLinkId: null }}
        mint={mint}
        onDownload={() => {
          setError(null);
          download(asset);
        }}
        onLinkEnd={(message) => setError(message)}
      />
    </div>
  );
};

export const FilePreviewDialog: React.FC<FilePreviewDialogProps> = ({
  asset,
  onClose,
  onOpenInDrive,
}) => {
  usePhoneBack(asset !== null, onClose);
  return (
    <Dialog
      open={asset !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        title={asset?.currentVersion?.filename ?? asset?.title ?? 'File preview'}
        className="max-w-3xl"
      >
        {asset && <PreviewBody asset={asset} onOpenInDrive={onOpenInDrive} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
};
