import React from 'react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';

interface RestoreConversationDialogProps {
  open: boolean;
  groupName: string;
  pending?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}

/** Confirms restoring a dissolved group: it comes back archived with nobody in it. */
export const RestoreConversationDialog: React.FC<RestoreConversationDialogProps> = ({
  open,
  groupName,
  pending = false,
  onConfirm,
  onOpenChange,
}) => (
  <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
    <DialogContent
      title={`Restore ${groupName}?`}
      description="The group comes back archived with no members, so nobody can use it yet. Assign an owner, unarchive it, then add members."
      className="max-w-sm p-0 overflow-hidden"
    >
      <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={pending} onClick={onConfirm}>
          Restore group
        </Button>
      </div>
    </DialogContent>
  </Dialog>
);
