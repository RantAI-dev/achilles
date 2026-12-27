import type { RefObject } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';

interface DeleteSheetDialogProps {
  name: string;
  onCancel(): void;
  onDelete(): void;
  returnTo: RefObject<HTMLButtonElement | null>;
}

export function DeleteSheetDialog({ name, onCancel, onDelete, returnTo }: DeleteSheetDialogProps) {
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent title={`Delete “${name}”?`} description="The sheet and everything on it are deleted." finalFocus={returnTo} className="max-w-sm">
        <div className="flex justify-end gap-2 px-5 py-3">
          <Button variant="outline" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" onClick={onDelete}>
            Delete sheet
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
