import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { formatMutationError } from '../../../api/errors';
import type { AssetResponse, SpaceResponse } from '../../../api/clients/workspace';
import { useRestoreAsset } from '../../../api/queries/useWorkspaceTrash';
import { Button } from '../../../components/ui/button';
import { isClosedKind } from '../../../lib/closedKinds';
import { AssetKindIcon, fullDateLabel, placeLabel } from './driveCells';
import { mayRestoreAsset } from './driveTypes';

interface TrashedAssetViewProps {
  asset: AssetResponse;
  currentUserId: string;
  spacesById: ReadonlyMap<string, SpaceResponse>;
  /** While the Spaces read is pending, a Space file's restore rights are not known yet. */
  spacesPending?: boolean;
  /** Back to the Trash view; offered only where the Trash list holds this file (see below). */
  onBack: () => void;
  /** Back to the Drive section the person was in, closing the file; for a viewer who may not restore. */
  onBackToDrive?: () => void;
  /** Focus the back button on mount, when this view replaces an open file (a trash frame). */
  autoFocusBack?: boolean;
}

/**
 * What opening a trashed row shows instead of the editor: where it was, when it was deleted and
 * when it goes forever, with Restore. A refusal keeps this screen and shows the server's message;
 * a restore refreshes the read, so the module then opens the editor itself.
 */
export const TrashedAssetView: React.FC<TrashedAssetViewProps> = ({
  asset,
  currentUserId,
  spacesById,
  spacesPending,
  onBack,
  onBackToDrive,
  autoFocusBack,
}) => {
  const restore = useRestoreAsset();
  const [error, setError] = useState<string | null>(null);
  const place = asset.space?.name ?? placeLabel(asset.owner.id, currentUserId);
  // Anyone who can read the file sees this screen, but the server refuses restore to a
  // non-owner, non-manager (a Space editor included): offer it only where it would succeed.
  // A closed kind is never offered it, though its owner or manager still has the Trash list.
  const mayRestoreByRights = mayRestoreAsset(asset, spacesById);
  const canRestore = mayRestoreByRights && !isClosedKind(asset.kind);
  // Until the Spaces list answers, mayRestoreAsset cannot tell a Space manager from anyone
  // else: show neither the back/restore actions nor the only-owner line for a Space file
  // (an unspaced file's rights need no Spaces answer).
  const actionsPending = Boolean(spacesPending && asset.space);

  const handleRestore = async () => {
    if (restore.isPending) return;
    setError(null);
    try {
      await restore.mutateAsync(asset.id);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <div className="h-full flex flex-col items-center justify-center gap-4 bg-background px-6 text-center">
      <span className="h-12 w-12 rounded-full bg-muted/60 inline-flex items-center justify-center">
        <Trash2 className="h-5 w-5 text-muted-foreground" />
      </span>
      <div className="space-y-1.5 max-w-md">
        <div className="text-sm font-medium text-foreground">
          <span className="inline-flex items-center gap-2 align-middle">
            <AssetKindIcon kind={asset.kind} />
            {asset.title}
          </span>{' '}
          is in Trash.
        </div>
        <p className="text-sm text-muted-foreground">
          It was in {place}
          {asset.trashedAt ? ` and was deleted on ${fullDateLabel(asset.trashedAt)}` : ''}.
          {asset.purgeAt ? ` Deleted forever on ${fullDateLabel(asset.purgeAt)}.` : ''}
        </p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      {!actionsPending && (
      <div className="flex items-center gap-2">
        {/* The Trash list holds exactly the files this person may restore, so only they are
            offered the way back to it; anyone else returns to the Drive section they were in. */}
        {mayRestoreByRights || !onBackToDrive ? (
          <Button type="button" variant="outline" size="md" onClick={onBack} autoFocus={autoFocusBack}>
            Back to Trash
          </Button>
        ) : (
          <Button type="button" variant="outline" size="md" onClick={onBackToDrive} autoFocus={autoFocusBack}>
            Back to Drive
          </Button>
        )}
        {canRestore && (
          <Button type="button" variant="default" size="md" disabled={restore.isPending} onClick={handleRestore}>
            Restore
          </Button>
        )}
      </div>
      )}
      {!actionsPending && isClosedKind(asset.kind) && (
        <p className="text-sm text-muted-foreground">This type of file can no longer be restored.</p>
      )}
      {!actionsPending && !isClosedKind(asset.kind) && !mayRestoreByRights && (
        <p className="text-sm text-muted-foreground">Only the owner or a Space manager can restore this file.</p>
      )}
    </div>
  );
};
