import React from 'react';
import { File } from 'lucide-react';
import { ASSET_META, AssetIcon } from '../../../components/ui/AssetBadge';
import { formatRelative } from '../../../lib/notifications/relativeTime';
import type { WorkspaceAssetType } from '../../../types/achilles';

/** The icon of one server kind; plain files have no editor icon, so they get a plain file glyph. */
export const AssetKindIcon: React.FC<{ kind: string }> = ({ kind }) => {
  if (kind in ASSET_META) {
    return <AssetIcon type={kind as WorkspaceAssetType} size="sm" />;
  }
  return (
    <span className="h-7 w-7 rounded-md border border-border bg-muted/60 inline-flex shrink-0 items-center justify-center">
      <File className="h-3.5 w-3.5 text-muted-foreground" />
    </span>
  );
};

/** The place chip of a file in no Space the viewer can see: their own Drive, or someone else's. */
export function placeLabel(ownerId: string, currentUserId: string): string {
  return ownerId === currentUserId ? 'My Drive' : 'Shared with Me';
}

/** The full date behind a relative Modified label, for its `title`. */
export function fullDateLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

/** A server timestamp as the Drive shows times ("12m", "3d"), with the full date on hover. */
export const ModifiedLabel: React.FC<{ updatedAt: string; className?: string }> = ({
  updatedAt,
  className,
}) => (
  <span className={className} title={fullDateLabel(updatedAt)}>
    {formatRelative(updatedAt, new Date()) || updatedAt}
  </span>
);
