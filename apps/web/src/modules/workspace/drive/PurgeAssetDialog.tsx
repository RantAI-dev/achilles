import React, { useEffect, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import type { AssetResponse } from '../../../api/clients/workspace';
import { usePurgeAsset } from '../../../api/queries/useWorkspaceTrash';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../../components/ui/dialog';

interface PurgeAssetDialogProps {
  asset: AssetResponse | null;
  onClose: () => void;
}

/** Permanently deletes one trashed asset, after naming it; a refusal stays in the dialog. */
export const PurgeAssetDialog: React.FC<PurgeAssetDialogProps> = ({ asset, onClose }) => {
  const purge = usePurgeAsset();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (asset) setError(null);
  }, [asset]);

  const pending = purge.isPending;

  const handleConfirm = async () => {
    if (!asset || pending) return;
    setError(null);
    try {
      await purge.mutateAsync(asset.id);
      onClose();
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <Dialog open={Boolean(asset)} onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="max-w-sm p-0 overflow-hidden" showCloseButton={false}>
        {asset && (
          <>
            <div className="px-4 py-3.5 border-b border-border flex items-center gap-3 shrink-0">
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-sm">Delete forever?</DialogTitle>
                <DialogDescription>
                  {asset.title} will be permanently deleted. This cannot be undone.
                </DialogDescription>
              </div>
              <DialogClose />
            </div>
            {(error || pending) && (
              <div className="px-4 py-3.5">
                {error ? (
                  <p role="alert" className="text-xs text-destructive">
                    {error}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">Deleting…</p>
                )}
              </div>
            )}
            <div className="px-4 py-2.5 bg-muted/35 border-t border-border flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={handleConfirm}>
                Delete forever
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
