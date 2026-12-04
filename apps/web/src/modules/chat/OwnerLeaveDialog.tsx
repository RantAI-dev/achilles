import React, { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import type { Member } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { buildMemberDisplayProfile } from './chatHelpers';

interface OwnerLeaveDialogProps {
  open: boolean;
  groupName: string;
  successors: readonly Member[];
  usersById: Map<string, UserProfile>;
  onOpenChange: (open: boolean) => void;
  /** Resolves once the leave has gone through; rejects with the server's error. */
  onConfirm: (transferTo: string) => Promise<void>;
}

/**
 * An owner who leaves names the successor first. The dialog stays open with the server's message if
 * the handover is refused.
 */
export const OwnerLeaveDialog: React.FC<OwnerLeaveDialogProps> = ({
  open,
  groupName,
  successors,
  usersById,
  onOpenChange,
  onConfirm,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSelectedId(null);
      setPending(false);
      setErrorMsg(null);
    }
  }, [open]);

  const handleConfirm = async () => {
    if (!selectedId || pending) return;
    setPending(true);
    setErrorMsg(null);
    try {
      await onConfirm(selectedId);
    } catch (err) {
      setErrorMsg(formatMutationError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Hand over ownership first"
        description={`You own ${groupName}. Pick the member who becomes the owner. You leave once they take over.`}
        className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col"
      >
        <div className="p-5 space-y-3 flex-1 min-h-0 overflow-y-auto">
          {errorMsg && (
            <p
              role="alert"
              className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
            >
              {errorMsg}
            </p>
          )}
          <div
            role="radiogroup"
            aria-label="New owner"
            className="rounded-md border border-border divide-y divide-border max-h-64 overflow-y-auto"
          >
            {successors.map((member) => {
              const selected = selectedId === member.userId;
              const { displayName, profile } = buildMemberDisplayProfile(member.userId, member, usersById);
              return (
                <button
                  key={member.userId}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setSelectedId(member.userId)}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer ${
                    selected ? 'bg-primary/8' : 'hover:bg-accent/60'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <UserAvatar user={profile} size="sm" />
                    <p className="text-sm font-medium text-foreground truncate">{displayName}</p>
                  </div>
                  <span
                    className={`h-4 w-4 rounded-full border flex items-center justify-center shrink-0 ${
                      selected ? 'bg-primary border-primary text-primary-foreground' : 'border-input'
                    }`}
                  >
                    {selected && <Check className="h-3 w-3" />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-end gap-2 shrink-0">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={!selectedId || pending}
            onClick={() => void handleConfirm()}
          >
            {pending ? 'Leaving…' : 'Leave group'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
