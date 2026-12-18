import React, { useState } from 'react';
import { toast } from 'sonner';
import { formatMutationError } from '../../../api/errors';
import type { EmptyTrashResponse } from '../../../api/clients/workspace';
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

/** Most calls one Empty Trash confirm makes, however much `hasMore` keeps answering. */
export const MAX_EMPTY_TRASH_CALLS = 50;

/** What one draining of Trash purged, held and missed, and the error that stopped it, if any. */
export interface EmptyTrashTotals {
  purged: number;
  skippedHeld: number;
  failed: number;
  error: unknown;
}

/**
 * Repeats one Empty Trash call while the server says `hasMore`, gathering the totals. A call
 * that purges nothing stops the drain: the server leaves a failed asset in Trash and lists it
 * first again, so `hasMore` would answer true forever. A throwing call stops it too, with the
 * totals already gathered kept beside the error.
 */
export async function drainEmptyTrash(
  emptyOnce: () => Promise<EmptyTrashResponse>
): Promise<EmptyTrashTotals> {
  const totals: EmptyTrashTotals = { purged: 0, skippedHeld: 0, failed: 0, error: null };
  try {
    let calls = 0;
    let outcome = await emptyOnce();
    calls += 1;
    for (;;) {
      totals.purged += outcome.purgedCount;
      totals.skippedHeld += outcome.skippedHeldCount;
      totals.failed += outcome.failedCount;
      if (!outcome.hasMore || outcome.purgedCount === 0 || calls >= MAX_EMPTY_TRASH_CALLS) break;
      outcome = await emptyOnce();
      calls += 1;
    }
  } catch (err) {
    totals.error = err;
  }
  return totals;
}

/**
 * Empties the caller's Trash, repeating the call while the server says `hasMore` (see
 * `drainEmptyTrash`), then reports the totals in one toast. A later call that throws toasts the
 * totals already purged together with the error; a first call that throws stays in the dialog.
 */
export const EmptyTrashDialog: React.FC<EmptyTrashDialogProps> = ({ open, onClose }) => {
  const emptyTrash = useEmptyTrash();
  const [error, setError] = useState<string | null>(null);
  const pending = emptyTrash.isPending;

  const handleConfirm = async () => {
    if (pending) return;
    setError(null);
    const { purged, skippedHeld, failed, error: drainError } = await drainEmptyTrash(() =>
      emptyTrash.mutateAsync()
    );
    if (drainError) {
      const message = formatMutationError(drainError);
      if (purged + skippedHeld + failed > 0) {
        onClose();
        toast.error(`${emptyTrashToast(purged, skippedHeld, failed)} ${message}`);
      } else {
        setError(message);
      }
      return;
    }
    onClose();
    toast.success(emptyTrashToast(purged, skippedHeld, failed));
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
        {(error || pending) && (
          <div className="px-4 py-3.5">
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">Emptying Trash…</p>
            )}
          </div>
        )}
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
