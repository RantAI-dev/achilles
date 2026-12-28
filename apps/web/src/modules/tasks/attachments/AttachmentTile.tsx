import React from 'react';
import {
  File,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  Lock,
  Unlink,
} from 'lucide-react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { Button } from '../../../components/ui/button';
import { formatBytes } from '../../../lib/formatBytes';
import { DriveGridThumbnail } from '../../workspace/drive/DriveGridThumbnail';
import { fileTypeLabel } from '../../workspace/drive/driveCells';

function FileTypeIcon({ contentType }: { contentType: string | null }) {
  const lower = (contentType ?? '').toLowerCase();
  const iconClass = 'h-7 w-7 text-muted-foreground/70';
  if (lower.startsWith('image/')) return <FileImage className={iconClass} aria-hidden="true" />;
  if (lower.startsWith('video/')) return <FileVideo className={iconClass} aria-hidden="true" />;
  if (lower.startsWith('audio/')) return <FileAudio className={iconClass} aria-hidden="true" />;
  if (lower.includes('zip') || lower.includes('tar') || lower.includes('gzip')) {
    return <FileArchive className={iconClass} aria-hidden="true" />;
  }
  if (lower.startsWith('text/') || lower === 'application/pdf' || lower.includes('word')) {
    return <FileText className={iconClass} aria-hidden="true" />;
  }
  return <File className={iconClass} aria-hidden="true" />;
}

export interface AttachmentTileProps {
  asset: AssetResponse;
  addedBy?: string | null;
  relationLabel?: string;
  canUnlink: boolean;
  unlinking?: boolean;
  onPreview: (asset: AssetResponse) => void;
  onUnlink?: () => void;
}

/**
 * Compact attachment tile showing an image/video thumbnail (via DriveGridThumbnail) or a type
 * icon, file name, type and size, who added it, click-to-preview, and an always-reachable Unlink.
 */
export const AttachmentTile: React.FC<AttachmentTileProps> = ({
  asset,
  addedBy,
  relationLabel,
  canUnlink,
  unlinking = false,
  onPreview,
  onUnlink,
}) => {
  const filename = asset.currentVersion?.filename ?? asset.title;
  const contentType = asset.currentVersion?.contentType ?? asset.fileSummary?.contentType ?? null;
  const sizeBytes = asset.currentVersion?.sizeBytes ?? asset.fileSummary?.sizeBytes ?? null;
  const versionId = asset.currentVersion?.id ?? asset.fileSummary?.currentVersionId ?? null;
  const hasThumbnail = Boolean(
    asset.fileSummary?.hasThumbnail ?? asset.currentVersion?.hasThumbnail,
  );
  const typeLabel = fileTypeLabel(contentType, filename);
  const sizeLabel = sizeBytes !== null ? formatBytes(sizeBytes) : '';
  const adder = addedBy || asset.owner.displayName;
  const typeParts = [relationLabel, typeLabel, sizeLabel || null].filter(Boolean);

  const fallbackIcon = (
    <div className="flex h-full w-full items-center justify-center">
      <FileTypeIcon contentType={contentType} />
    </div>
  );

  return (
    <li className="relative flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-background">
      <button
        type="button"
        onClick={() => onPreview(asset)}
        aria-label={`Preview ${filename}`}
        className="group/file flex min-w-0 flex-1 flex-col text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
      >
        <div className="relative h-20 w-full shrink-0 overflow-hidden border-b border-border/60 bg-muted/40">
          {hasThumbnail ? (
            <DriveGridThumbnail
              assetId={asset.id}
              versionId={versionId}
              contentType={contentType ?? 'application/octet-stream'}
              fallback={fallbackIcon}
            />
          ) : (
            fallbackIcon
          )}
        </div>
        <div className="min-w-0 space-y-0.5 px-2.5 py-2">
          <span
            className="block truncate text-xs font-medium text-foreground decoration-border underline-offset-2 group-hover/file:underline"
            title={filename}
          >
            {filename}
          </span>
          <span className="block truncate text-[11px] tabular-nums text-muted-foreground">
            {typeParts.join(' · ')}
          </span>
          {adder && (
            <span className="block truncate text-[11px] text-fg-3">
              Added by {adder}
            </span>
          )}
        </div>
      </button>
      {canUnlink && onUnlink && (
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={`Unlink ${filename}`}
          title="Unlink file (does not delete the file from Drive)"
          disabled={unlinking}
          onClick={onUnlink}
          className="absolute right-1.5 top-1.5 h-8 w-8 bg-background text-muted-foreground hover:text-foreground max-md:h-11 max-md:w-11"
        >
          <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      )}
    </li>
  );
};

/** Locked tile for a restricted Workspace file; never reveals name or id. */
export const LockedAttachmentTile: React.FC = () => (
  <li className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-background">
    <div className="flex h-20 w-full shrink-0 items-center justify-center border-b border-border/60 bg-muted/40">
      <Lock className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
    </div>
    <div className="min-w-0 space-y-0.5 px-2.5 py-2">
      <p className="truncate text-xs font-medium text-foreground">Restricted file</p>
      <p className="text-[11px] text-fg-3">You don&apos;t have access to open this file.</p>
    </div>
  </li>
);

/** Tile for a file the viewer may open whose details failed to load; not an access problem. */
export const UnavailableAttachmentTile: React.FC<{ title?: string | null }> = ({ title }) => (
  <li className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-background">
    <div className="flex h-20 w-full shrink-0 items-center justify-center border-b border-border/60 bg-muted/40">
      <File className="h-7 w-7 text-muted-foreground/70" aria-hidden="true" />
    </div>
    <div className="min-w-0 space-y-0.5 px-2.5 py-2">
      <p className="truncate text-xs font-medium text-foreground">{title || 'File'}</p>
      <p className="text-[11px] text-fg-3">Could not load this file. Reopen the work to try again.</p>
    </div>
  </li>
);

/** Loading tile while a linked Workspace file's metadata is fetched. */
export const LoadingAttachmentTile: React.FC = () => (
  <li
    aria-label="Loading attachment"
    className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-background"
  >
    <div className="h-20 w-full shrink-0 border-b border-border/60 bg-muted/40" />
    <div className="space-y-1.5 px-2.5 py-2">
      <div className="h-3 w-3/4 rounded bg-muted" />
      <div className="h-2.5 w-1/2 rounded bg-muted/70" />
    </div>
  </li>
);

export interface AttachmentsEmptyStateProps {
  canAttach: boolean;
  dragOver: boolean;
}

export const AttachmentsEmptyState: React.FC<AttachmentsEmptyStateProps> = ({
  canAttach,
  dragOver,
}) => {
  if (!canAttach) {
    return <p className="text-[13px] text-fg-3">No attachments.</p>;
  }
  return (
    <div
      className={`rounded-md border border-dashed px-3 py-3 text-center text-xs transition-colors ${
        dragOver
          ? 'border-primary bg-primary/5 font-medium text-primary'
          : 'border-border/80 text-fg-3'
      }`}
    >
      Drop files here, or use Attach
    </div>
  );
};
