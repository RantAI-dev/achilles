import React, { useEffect, useState } from 'react';
import { Pencil } from 'lucide-react';
import { formatMutationError } from '../../../api/errors';
import { useRenameAsset } from '../../../api/queries/useWorkspaceAssets';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../../components/ui/dialog';

interface RenameAssetDialogProps {
  asset: { id: string; title: string } | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Rename one file. The name is trimmed and an empty one is refused here; a refusal from the
 * server stays in the dialog, so the reader can fix the name and try again.
 */
export const RenameAssetDialog: React.FC<RenameAssetDialogProps> = ({
  asset,
  open,
  onOpenChange,
}) => {
  const rename = useRenameAsset();
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open && asset) {
      setTitle(asset.title);
      setError(null);
    }
  }, [open, asset]);

  const trimmed = title.trim();
  const pending = rename.isPending;

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!asset || !trimmed || pending) return;
    try {
      await rename.mutateAsync({ assetId: asset.id, body: { title: trimmed } });
      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <Dialog open={open && Boolean(asset)} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-sm p-0 overflow-hidden" showCloseButton={false}>
        {asset && (
          <form onSubmit={handleSave}>
            <div className="px-4 py-3.5 border-b border-border flex items-center gap-3 shrink-0">
              <div className="h-8 w-8 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                <Pencil className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-sm">Rename</DialogTitle>
                <DialogDescription className="truncate">{asset.title}</DialogDescription>
              </div>
              <DialogClose />
            </div>

            <div className="px-4 py-3.5 space-y-2">
              <label className="sr-only" htmlFor="rename-asset-title">
                New name
              </label>
              <input
                id="rename-asset-title"
                autoFocus
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setError(null);
                }}
                placeholder="File name"
                className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
            </div>

            <div className="px-4 py-2.5 bg-muted/35 border-t border-border flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!trimmed || pending}>
                Rename
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
};
