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

/** The plain total Empty Trash reports after its last call: purged always, held and missed when not 0. */
export function emptyTrashToast(purged: number, skippedHeld: number, failed: number, more = false): string {
  const deleted = `Deleted ${purged} ${purged === 1 ? 'file' : 'files'} forever.`;
  const held = skippedHeld > 0 ? ` ${skippedHeld} kept because of a legal hold.` : '';
  const missed = failed > 0 ? ` ${failed} could not be deleted.` : '';
  const remaining = more ? ' Some files are still in Trash.' : '';
  return `${deleted}${held}${missed}${remaining}`;
}

/** Most calls one Empty Trash confirm makes, however much `hasMore` keeps answering. */
export const MAX_EMPTY_TRASH_CALLS = 50;

/** What one draining of Trash purged, held and missed, whether more remain, and the error that stopped it, if any. */
export interface EmptyTrashTotals {
  purged: number;
  skippedHeld: number;
  failed: number;
  /** True when the drain stopped while the server still answered `hasMore`. */
  more: boolean;
  error: unknown;
}

/**
 * Repeats one Empty Trash call while the server says `hasMore`, passing its `nextCursor` so the
 * next call starts after the rows already examined. A call that purges nothing with no cursor, or
 * with the cursor it was sent, stops the drain: the next call would examine the same rows again,
 * so `hasMore` could answer true forever. A throwing call stops it too, with the totals already
 * gathered kept beside the error. Refused rows count as missed.
 */
export async function drainEmptyTrash(
  emptyOnce: (cursor: string | null) => Promise<EmptyTrashResponse>
): Promise<EmptyTrashTotals> {
  const totals: EmptyTrashTotals = { purged: 0, skippedHeld: 0, failed: 0, more: false, error: null };
  try {
    let calls = 0;
    let sentCursor: string | null = null;
    let outcome = await emptyOnce(null);
    calls += 1;
    for (;;) {
      totals.purged += outcome.purgedCount;
      totals.skippedHeld += outcome.skippedHeldCount;
      totals.failed += outcome.failedCount + outcome.skippedRefusedCount;
      const cursor = outcome.nextCursor ?? null;
      const stuck = outcome.purgedCount === 0 && (cursor === null || cursor === sentCursor);
      // Set before the next call, so a call that throws still reports what the last answer left.
      totals.more = outcome.hasMore;
      if (!outcome.hasMore || stuck || calls >= MAX_EMPTY_TRASH_CALLS) break;
      sentCursor = cursor;
      outcome = await emptyOnce(cursor);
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
    const { purged, skippedHeld, failed, more, error: drainError } = await drainEmptyTrash((cursor) =>
      emptyTrash.mutateAsync(cursor)
    );
    if (drainError) {
      const message = formatMutationError(drainError);
      if (purged + skippedHeld + failed > 0) {
        onClose();
        toast.error(`${emptyTrashToast(purged, skippedHeld, failed, more)} ${message}`);
      } else {
        setError(message);
      }
      return;
    }
    onClose();
    toast.success(emptyTrashToast(purged, skippedHeld, failed, more));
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
