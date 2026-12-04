import React from 'react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';

interface ArchiveConfirmDialogProps {
  open: boolean;
  groupName: string;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}

/** Confirms archiving a group: nothing can be written to it until an owner or admin unarchives it. */
export const ArchiveConfirmDialog: React.FC<ArchiveConfirmDialogProps> = ({
  open,
  groupName,
  onConfirm,
  onOpenChange,
}) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      title={`Archive ${groupName}?`}
      description="Archive this group? Nobody can send, react or pin until it is unarchived. Members can still read it."
      className="max-w-sm p-0 overflow-hidden"
    >
      <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="button" size="sm" onClick={onConfirm}>
          Archive group
        </Button>
      </div>
    </DialogContent>
  </Dialog>
);
