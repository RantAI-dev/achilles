import React from 'react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import type { Member } from '../../api/clients/chat';

export type MemberConfirmRequest = { kind: 'remove' | 'transfer'; member: Member };

interface MemberConfirmDialogProps {
  request: MemberConfirmRequest | null;
  groupName: string;
  pending: boolean;
  onConfirm: (request: MemberConfirmRequest) => void;
  onOpenChange: (open: boolean) => void;
}

/** Confirms the two member actions that cannot be undone at a glance: removal and ownership transfer. */
export const MemberConfirmDialog: React.FC<MemberConfirmDialogProps> = ({
  request,
  groupName,
  pending,
  onConfirm,
  onOpenChange,
}) => {
  const name = request?.member.displayName ?? '';
  const isRemove = request?.kind === 'remove';

  return (
    <Dialog open={request !== null} onOpenChange={onOpenChange}>
      {request && (
        <DialogContent
          title={isRemove ? `Remove ${name} from ${groupName}?` : `Make ${name} the owner?`}
          description={
            isRemove
              ? 'They stop receiving messages in this group. An owner or admin can add them back later.'
              : `Ownership of ${groupName} moves to ${name}. You become an admin.`
          }
          className="max-w-sm p-0 overflow-hidden"
        >
          <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant={isRemove ? 'destructive' : 'default'}
              size="sm"
              disabled={pending}
              onClick={() => onConfirm(request)}
            >
              {isRemove ? 'Remove from group' : 'Transfer ownership'}
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
};
