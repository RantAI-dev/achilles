import React from 'react';
import { Eye, Lock, Unlink } from 'lucide-react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { Button } from '../../../components/ui/button';
import { formatBytes } from '../../../lib/formatBytes';
import { AssetKindIcon, fileTypeLabel } from '../../workspace/drive/driveCells';

export interface ItemFileRowProps {
  asset: AssetResponse;
  addedBy?: string | null;
  relationLabel?: string;
  canUnlink: boolean;
  unlinking?: boolean;
  onPreview: (asset: AssetResponse) => void;
  onUnlink?: () => void;
}

/** One linked Drive file row showing name, type, size, and who added it; click opens preview. */
export const ItemFileRow: React.FC<ItemFileRowProps> = ({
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
  const typeLabel = fileTypeLabel(contentType, filename);
  const sizeLabel = sizeBytes !== null ? formatBytes(sizeBytes) : '';
  const adder = addedBy || asset.owner.displayName;
  const metaParts = [
    relationLabel,
    typeLabel,
    sizeLabel || null,
    adder ? `Added by ${adder}` : null,
  ].filter(Boolean);

  return (
    <li className="flex flex-wrap items-center gap-2 rounded-md px-1 py-1 text-[13px]">
      <button
        type="button"
        onClick={() => onPreview(asset)}
        className="group/file flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left hover:bg-accent/60 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
        aria-label={`Preview ${filename}`}
      >
        <AssetKindIcon kind={asset.kind} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-foreground underline decoration-border underline-offset-[3px] group-hover/file:decoration-current">
            {filename}
          </span>
          <span className="block truncate text-xs text-muted-foreground">
            {metaParts.join(' · ')}
          </span>
        </span>
        <Eye className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
      {canUnlink && onUnlink && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Unlink ${filename}`}
          title="Unlink file (does not delete the file from Drive)"
          disabled={unlinking}
          onClick={onUnlink}
          className="h-8 max-md:h-11"
        >
          <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
          Unlink
        </Button>
      )}
    </li>
  );
};

export interface LockedResourceRowProps {
  title?: string;
  description?: string;
}

/** Locked row for any linked file or source the viewer may not open; never reveals name or id. */
export const LockedResourceRow: React.FC<LockedResourceRowProps> = ({
  title = 'Restricted source',
  description = "You don't have access to this file.",
}) => (
  <li className="flex items-center gap-2 rounded-md px-1 py-1.5 text-[13px]">
    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
      <Lock className="h-3.5 w-3.5" aria-hidden="true" />
    </span>
    <div className="min-w-0">
      <p className="font-medium text-foreground">{title}</p>
      <p className="text-xs text-fg-3">{description}</p>
    </div>
  </li>
);
