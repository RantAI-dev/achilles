import React from 'react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';

interface DissolveConfirmDialogProps {
  open: boolean;
  groupName: string;
  /** The dissolve request is in flight: both buttons are disabled and the dialog cannot be dismissed. */
  pending?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}

/** Confirms dissolving a group: every member loses it, and only an org admin can bring it back. */
export const DissolveConfirmDialog: React.FC<DissolveConfirmDialogProps> = ({
  open,
  groupName,
  pending = false,
  onConfirm,
  onOpenChange,
}) => (
  <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
    <DialogContent
      title={`Dissolve ${groupName}?`}
      description={`Members lose access to ${groupName} and can no longer read or send in it. An org admin can restore it from Admin → Chats.`}
      className="max-w-sm p-0 overflow-hidden"
    >
      <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={onConfirm}>
          Dissolve group
        </Button>
      </div>
    </DialogContent>
  </Dialog>
);
