import React, { useCallback, useState } from 'react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { triggerFileDownload } from '../../../api/clients/fileDownload';
import { formatMutationError, isRefused } from '../../../api/errors';
import { useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { Button } from '../../../components/ui/button';
import { formatBytes } from '../../../lib/formatBytes';
import { AiExcludedBadge } from './AiExcludedBadge';
import { AssetHeaderActions, type HeaderAction } from './AssetHeaderActions';
import { FilePreview } from './FilePreview';
import { useFileVersionEntry } from './fileVersionEntry';
import { isShareLinkEndError, useMintFileDownload, type MintFileDownload } from './useAssetDownload';
import { invalidateAssetRead } from './useAssetRecheck';

interface FileViewProps {
  asset: AssetResponse;
  /** The link that opened this file alone, or null when normal access is what opened it. */
  shareLinkId: string | null;
  /** Why the opening link ended (the session's link-end line), or null. */
  linkEnd: string | null;
  onBack: () => void;
  /** Non-link download failures (a toast at the module level). */
  onError?: (err: unknown) => void;
  /** Opens Trash, where a version that found no room can make some. */
  onOpenTrash?: () => void;
  /** The minter to use instead of the transport one; tests inject theirs. */
  mint?: MintFileDownload;
}

/**
 * An opened Drive file: its name, size and type, a Download and Back to Drive, then the
 * preview its type allows. Name and size come from the single read's currentVersion.
 */
export const FileView: React.FC<FileViewProps> = ({
  asset,
  shareLinkId,
  linkEnd,
  onBack,
  onError,
  onOpenTrash,
  mint: mintOverride,
}) => {
  const external = useRuntime().router.external('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const hookMint = useMintFileDownload(asset.id, shareLinkId);
  const mint = mintOverride ?? hookMint;
  // The end of a link is kept with that link's id: it shows only while that link opened the file, so
  // it cannot outlive the link (a normal read that answers, or another file, drops it).
  const [localLinkEnd, setLocalLinkEnd] = useState<{ linkId: string | null; message: string } | null>(null);
  const localMessage = localLinkEnd !== null && localLinkEnd.linkId === shareLinkId ? localLinkEnd.message : null;
  const endedLink = linkEnd ?? localMessage;

  const handleLinkEnd = useCallback(
    (message: string) => setLocalLinkEnd({ linkId: shareLinkId, message }),
    [shareLinkId],
  );

  const version = asset.currentVersion ?? null;
  const filename = version?.filename ?? asset.title;
  const contentType = version?.contentType ?? null;
  const sizeBytes = version?.sizeBytes ?? null;
  const sizeText = sizeBytes !== null ? formatBytes(sizeBytes) : '';

  const download = useCallback(() => {
    void (async () => {
      try {
        const target = await mint('attachment');
        await triggerFileDownload(external, target.url, target.filename);
      } catch (err) {
        // A refused mint may mean access was lost: the open file's read decides whether the
        // file stays open (a refused re-read closes this view) or this mint alone failed.
        if (isRefused(err)) void invalidateAssetRead(queryClient, epoch, asset.id);
        if (isShareLinkEndError(err)) {
          setLocalLinkEnd({ linkId: shareLinkId, message: formatMutationError(err) });
        } else {
          onError?.(err);
        }
      }
    })();
  }, [mint, external, onError, shareLinkId, queryClient, epoch, asset.id]);

  const meta = [sizeText, contentType].filter(Boolean).join(' · ');

  const versions = useFileVersionEntry();
  const versionActions: HeaderAction[] = [];
  // A share link may raise the role its answer names; the history is for the file's own editors.
  if (versions && shareLinkId === null && versions.offered(asset)) {
    versionActions.push({ icon: 'history', label: 'Version history', run: (from) => versions.openHistory(asset, from) });
    if (versions.offersUpload(asset)) {
      versionActions.push({ icon: 'upload', label: 'Upload new version', run: (from) => versions.uploadVersion(asset, from) });
    }
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-3">
        <Button type="button" variant="outline" size="md" onClick={onBack} aria-label="Back to Drive">
          Back to Drive
        </Button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="min-w-0 truncate text-base font-semibold text-foreground">{asset.title}</h1>
            {asset.aiExcluded && <AiExcludedBadge />}
          </div>
          {meta && <p className="truncate text-xs text-muted-foreground">{meta}</p>}
        </div>
        <AssetHeaderActions actions={versionActions} />
        <Button
          type="button"
          variant="default"
          size="md"
          onClick={download}
          disabled={version === null}
          aria-label="Download"
        >
          Download
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {versions?.uploadRows(asset.id, onOpenTrash)}
        {endedLink ? (
          <div className="flex min-h-40 items-center justify-center rounded-lg border border-border bg-muted/30 px-6 py-10 text-center">
            <p role="alert" className="max-w-md text-sm font-medium text-foreground">
              {endedLink}
            </p>
          </div>
        ) : version === null ? (
          <div className="flex min-h-40 items-center justify-center rounded-lg border border-border bg-muted/30 px-6 py-10 text-center">
            <p className="max-w-md text-sm text-muted-foreground">
              This file has no uploaded content yet.
            </p>
          </div>
        ) : (
          <FilePreview
            // Keyed by the version, so a restore or an upload shows nothing of the one before.
            key={version.id}
            contentType={contentType}
            filename={filename}
            sizeBytes={sizeBytes}
            fileKey={{ assetId: asset.id, versionId: version.id, shareLinkId }}
            mint={mint}
            onDownload={download}
            onLinkEnd={handleLinkEnd}
          />
        )}
      </div>
    </div>
  );
};
