import React, { useState } from 'react';
import { toast } from 'sonner';
import { formatMutationError } from '../../../api/errors';
import { useEmptyTrash } from '../../../api/queries/useWorkspaceTrash';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../../components/ui/dialog';

interface EmptyTrashDialogProps {
  open: boolean;
  onClose: () => void;
}

/** The plain total Empty Trash reports after its last call: purged always, held and failed when not 0. */
export function emptyTrashToast(purged: number, skippedHeld: number, failed: number): string {
  const deleted = `Deleted ${purged} ${purged === 1 ? 'file' : 'files'} forever.`;
  const held = skippedHeld > 0 ? ` ${skippedHeld} kept because of a legal hold.` : '';
  const missed = failed > 0 ? ` ${failed} could not be deleted.` : '';
  return `${deleted}${held}${missed}`;
}

/**
 * Empties the caller's Trash. The server purges at most 500 per call and answers `hasMore`, so
 * this repeats the call until it says done, then reports the totals in one toast.
 */
export const EmptyTrashDialog: React.FC<EmptyTrashDialogProps> = ({ open, onClose }) => {
  const emptyTrash = useEmptyTrash();
  const [error, setError] = useState<string | null>(null);
  const pending = emptyTrash.isPending;

  const handleConfirm = async () => {
    if (pending) return;
    setError(null);
    try {
      let purged = 0;
      let skippedHeld = 0;
      let failed = 0;
      let outcome = await emptyTrash.mutateAsync();
      purged += outcome.purgedCount;
      skippedHeld += outcome.skippedHeldCount;
      failed += outcome.failedCount;
      while (outcome.hasMore) {
        outcome = await emptyTrash.mutateAsync();
        purged += outcome.purgedCount;
        skippedHeld += outcome.skippedHeldCount;
        failed += outcome.failedCount;
      }
      onClose();
      toast.success(emptyTrashToast(purged, skippedHeld, failed));
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) {
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent className="max-w-sm p-0 overflow-hidden" showCloseButton={false}>
        <div className="px-4 py-3.5 border-b border-border flex items-center gap-3 shrink-0">
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-sm">Empty Trash?</DialogTitle>
            <DialogDescription>
              Every file in your Trash will be permanently deleted. This cannot be undone.
            </DialogDescription>
          </div>
          <DialogClose />
        </div>
        <div className="px-4 py-3.5">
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
            onClick={() => {
              setError(null);
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={handleConfirm}>
            Empty Trash
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
