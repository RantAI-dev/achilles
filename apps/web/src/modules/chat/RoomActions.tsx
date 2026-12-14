import React, { useState } from 'react';
import { toast } from 'sonner';
import { Archive, ArchiveRestore, LogOut, Trash2, type LucideIcon } from 'lucide-react';
import type { Conversation, Member } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import type { UserProfile } from '../../types/achilles';
import { ArchiveConfirmDialog } from './ArchiveConfirmDialog';
import { conversationDisplayName } from './chatHelpers';
import { DissolveConfirmDialog } from './DissolveConfirmDialog';
import { eligibleSuccessors } from './groupPermissions';
import { OwnerLeaveDialog } from './OwnerLeaveDialog';

export interface RoomActionsProps {
  conversation: Conversation;
  usersById: Map<string, UserProfile>;
  /** The roster, used to tell whether the caller is the owner who must hand over first. */
  members?: readonly Member[];
  /** False while the roster is loading: the owner's leave flow depends on it, so Leave waits. */
  membersLoaded?: boolean;
  currentUserId?: string;
  /** Leaves the channel. An owner passes the successor's id; the promise rejects if the server refuses. */
  onLeave?: (transferTo?: string) => Promise<void> | void;
  /** The caller may archive or unarchive this group: its owner or admin, or an org admin. */
  canArchive?: boolean;
  /** Resolves to `false` when the archive request failed, which keeps the confirm dialog open. */
  onArchive?: () => Promise<boolean> | void;
  onUnarchive?: () => void;
  /** The caller may dissolve this group: its owner, or an org owner or admin of its org (docs/chat.md). */
  canDissolve?: boolean;
  /** Resolves to `false` when the dissolve request failed, which keeps the confirm dialog open. */
  onDissolve?: () => Promise<boolean> | void;
}

export interface RoomAction {
  label: string;
  Icon: LucideIcon;
  destructive: boolean;
  run: () => void;
}

/**
 * What the caller may do to the whole group: archive, dissolve or leave it. The header's menu shows
 * these on a desktop and the Details page on a phone; `dialogs` must be rendered by whichever does.
 */
export function useRoomActions({
  conversation,
  usersById,
  members = [],
  currentUserId,
  onLeave,
  canArchive = false,
  onArchive,
  onUnarchive,
  canDissolve = false,
  onDissolve,
}: RoomActionsProps): { actions: RoomAction[]; dialogs: React.ReactNode } {
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [handoverOpen, setHandoverOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [archivePending, setArchivePending] = useState(false);
  const [dissolveConfirmOpen, setDissolveConfirmOpen] = useState(false);
  const [dissolvePending, setDissolvePending] = useState(false);

  const title = conversationDisplayName(conversation);
  const showLeaveMenu = Boolean(onLeave) && conversation.kind === 'channel';
  const archived = conversation.archivedAt !== null;
  const showArchiveItem = canArchive && conversation.kind === 'channel';
  const showDissolveItem = canDissolve && conversation.kind === 'channel';

  const successors = currentUserId ? eligibleSuccessors(members, currentUserId) : [];
  const callerIsOwner =
    currentUserId !== undefined && members.some((m) => m.userId === currentUserId && m.role === 'owner');
  // An owner with an eligible successor must hand over first; otherwise the plain confirm applies.
  const needsHandover = callerIsOwner && successors.length > 0;

  const handleSimpleLeave = async () => {
    setLeaveConfirmOpen(false);
    try {
      await onLeave?.();
    } catch (err) {
      toast.error(formatMutationError(err));
    }
  };

  const actions: RoomAction[] = [];
  if (showArchiveItem) {
    actions.push({
      label: archived ? 'Unarchive group' : 'Archive group',
      Icon: archived ? ArchiveRestore : Archive,
      destructive: false,
      run: () => (archived ? onUnarchive?.() : setArchiveConfirmOpen(true)),
    });
  }
  if (showDissolveItem) {
    actions.push({ label: 'Dissolve group', Icon: Trash2, destructive: true, run: () => setDissolveConfirmOpen(true) });
  }
  if (showLeaveMenu) {
    actions.push({
      label: 'Leave group',
      Icon: LogOut,
      destructive: true,
      run: () => (needsHandover ? setHandoverOpen(true) : setLeaveConfirmOpen(true)),
    });
  }

  const dialogs = (
    <>
      {showArchiveItem && (
        <ArchiveConfirmDialog
          open={archiveConfirmOpen}
          groupName={title}
          pending={archivePending}
          onOpenChange={setArchiveConfirmOpen}
          onConfirm={() => {
            setArchivePending(true);
            void Promise.resolve(onArchive?.())
              .then((ok) => {
                if (ok !== false) setArchiveConfirmOpen(false);
              })
              .finally(() => setArchivePending(false));
          }}
        />
      )}

      {showDissolveItem && (
        <DissolveConfirmDialog
          open={dissolveConfirmOpen}
          groupName={title}
          pending={dissolvePending}
          onOpenChange={setDissolveConfirmOpen}
          onConfirm={() => {
            setDissolvePending(true);
            void Promise.resolve(onDissolve?.())
              .then((ok) => {
                if (ok !== false) setDissolveConfirmOpen(false);
              })
              .finally(() => setDissolvePending(false));
          }}
        />
      )}

      {showLeaveMenu && needsHandover && (
        <OwnerLeaveDialog
          open={handoverOpen}
          groupName={title}
          successors={successors}
          usersById={usersById}
          onOpenChange={setHandoverOpen}
          onConfirm={async (transferTo) => {
            await onLeave?.(transferTo);
          }}
        />
      )}

      {showLeaveMenu && !needsHandover && (
        <Dialog open={leaveConfirmOpen} onOpenChange={setLeaveConfirmOpen}>
          <DialogContent
            title="Leave group?"
            description={`You will stop receiving messages in ${title}. A member can add you back later.`}
            className="max-w-sm p-0 overflow-hidden"
          >
            <div className="px-5 py-3.5 bg-muted/40 flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setLeaveConfirmOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => void handleSimpleLeave()}
              >
                Leave group
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
  return { actions, dialogs };
}

/** The same actions as rows at the end of the phone's Details page. */
export const RoomActionRows: React.FC<RoomActionsProps> = (props) => {
  const { actions, dialogs } = useRoomActions(props);
  return (
    <>
      {actions.length > 0 && (
        <div className="-mx-2">
          {actions.map(({ label, Icon, destructive, run }) => (
            <button
              key={label}
              type="button"
              disabled={props.membersLoaded === false}
              onClick={run}
              className={`flex h-[50px] w-full cursor-pointer items-center gap-3.5 rounded-[14px] px-2 text-left text-base outline-none active:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                destructive ? 'text-rose-600 dark:text-rose-400' : 'text-foreground'
              }`}
            >
              <Icon className="h-5 w-5" />
              {label}
            </button>
          ))}
        </div>
      )}
      {dialogs}
    </>
  );
};
