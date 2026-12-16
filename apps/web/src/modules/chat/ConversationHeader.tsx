import React, { useState } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { Menu } from '@base-ui/react/menu';
import { toast } from 'sonner';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Globe,
  Info,
  LogOut,
  MoreHorizontal,
  Trash2,
} from 'lucide-react';
import type { Conversation, Member } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button, buttonVariants } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { CallButtons } from './CallButtons';
import { buildPeerUserProfile, conversationDisplayName } from './chatHelpers';
import { roomStatusLine } from './roomStatusLine';
import { ArchiveConfirmDialog } from './ArchiveConfirmDialog';
import { DissolveConfirmDialog } from './DissolveConfirmDialog';
import { OwnerLeaveDialog } from './OwnerLeaveDialog';
import { eligibleSuccessors } from './groupPermissions';

interface ConversationHeaderProps {
  conversation: Conversation;
  usersById: Map<string, UserProfile>;
  onBack: () => void;
  onOpenGroupInfo: () => void;
  groupInfoOpen?: boolean;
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

export const ConversationHeader: React.FC<ConversationHeaderProps> = ({
  conversation,
  usersById,
  onBack,
  onOpenGroupInfo,
  groupInfoOpen = false,
  members = [],
  membersLoaded = true,
  currentUserId,
  onLeave,
  canArchive = false,
  onArchive,
  onUnarchive,
  canDissolve = false,
  onDissolve,
}) => {
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [handoverOpen, setHandoverOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [archivePending, setArchivePending] = useState(false);
  const [dissolveConfirmOpen, setDissolveConfirmOpen] = useState(false);
  const [dissolvePending, setDissolvePending] = useState(false);

  const title = conversationDisplayName(conversation);
  const peerProfile =
    conversation.kind === 'channel' ? null : buildPeerUserProfile(conversation, usersById);
  const { canAccess } = useAccess();
  const showPresence = canAccess('presence');
  const statusLine = roomStatusLine(conversation, membersLoaded ? members : [], usersById, showPresence);
  const showLeaveMenu = Boolean(onLeave) && conversation.kind === 'channel';
  const archived = conversation.archivedAt !== null;
  const showArchiveItem = canArchive && conversation.kind === 'channel';
  const showDissolveItem = canDissolve && conversation.kind === 'channel';
  const avatar =
    conversation.kind === 'channel' ? (
      <GroupAvatar name={title} id={conversation.id} size="md" />
    ) : peerProfile ? (
      <UserAvatar user={peerProfile} size="md" showPresence={showPresence} />
    ) : null;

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

  return (
    <header className="h-14 px-3 md:pl-4 md:pr-2 border-b border-border flex items-center justify-between gap-2 md:gap-3 shrink-0">
      <div className="flex flex-1 items-center gap-2 md:gap-2.5 min-w-0">
        {/* From md up the list stays beside the room, so there is nothing to go back to. */}
        <Button
          variant="ghost"
          size="iconSm"
          aria-label="Back to conversations"
          onClick={onBack}
          className="shrink-0 md:hidden"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>

        {/* The button lies over the avatar and name, so the name stays a heading. */}
        <div className="relative -ml-1.5 flex min-w-0 items-center gap-2 rounded-[10px] px-1.5 py-1 transition-colors duration-150 md:gap-2.5 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted/70">
          {/* Below sm the avatar goes, so the title gets the width a 390 px phone leaves. */}
          {avatar && (
            <div data-testid="room-header-avatar" className="max-sm:hidden shrink-0">
              {avatar}
            </div>
          )}
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="min-w-0 truncate text-base font-semibold leading-5 text-foreground md:text-sm md:leading-5">
                {title}
              </h1>
              {conversation.kind !== 'ext_dm' && (conversation.isExternal || conversation.hasExternalGuests) && (
                <span className="hidden shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-[7px] py-px text-xs font-medium text-amber-700 dark:text-amber-300 md:inline-flex">
                  <Globe className="h-3.5 w-3.5" />
                  {conversation.isExternal ? 'External' : 'External Guest'}
                </span>
              )}
            </div>
            {/* Keeps its line while the members load, so the title does not move. */}
            <p data-testid="room-header-status" className="h-[18px] truncate text-[13px] leading-[18px] text-muted-foreground tabular-nums">
              {statusLine}
            </p>
          </div>
          <button
            type="button"
            aria-label="Details"
            aria-pressed={groupInfoOpen}
            onClick={onOpenGroupInfo}
            className="absolute inset-0 cursor-pointer rounded-[10px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          />
        </div>
      </div>

      <div className="flex items-center gap-0.5 shrink-0">
        <CallButtons conversation={conversation} />
        <Menu.Root>
          <Tooltip content="Conversation options">
            <Menu.Trigger
              aria-label="Conversation options"
              data-room-focus-return
              className={buttonVariants({ variant: 'ghost', size: 'iconSm' })}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Menu.Trigger>
          </Tooltip>
          <Menu.Portal>
            <Menu.Positioner sideOffset={6} align="end" className="z-50">
              <Menu.Popup className="w-44 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                <Menu.Item
                  onClick={onOpenGroupInfo}
                  className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <Info className="h-4 w-4" />
                  <span>{groupInfoOpen ? 'Hide details' : 'Details'}</span>
                </Menu.Item>
                {showArchiveItem && (
                  <Menu.Item
                    disabled={!membersLoaded}
                    onClick={() => (archived ? onUnarchive?.() : setArchiveConfirmOpen(true))}
                    className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    {archived ? <ArchiveRestore className="h-4 w-4" /> : <Archive className="h-4 w-4" />}
                    <span>{archived ? 'Unarchive group' : 'Archive group'}</span>
                  </Menu.Item>
                )}
                {showDissolveItem && (
                  <Menu.Item
                    disabled={!membersLoaded}
                    onClick={() => setDissolveConfirmOpen(true)}
                    className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-rose-600 dark:text-rose-400 cursor-pointer outline-none data-[highlighted]:bg-rose-500/10 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    <Trash2 className="h-4 w-4" />
                    <span>Dissolve group</span>
                  </Menu.Item>
                )}
                {showLeaveMenu && (
                  <Menu.Item
                    disabled={!membersLoaded}
                    onClick={() => (needsHandover ? setHandoverOpen(true) : setLeaveConfirmOpen(true))}
                    className="flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-rose-600 dark:text-rose-400 cursor-pointer outline-none data-[highlighted]:bg-rose-500/10 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                  >
                    <LogOut className="h-4 w-4" />
                    <span>Leave group</span>
                  </Menu.Item>
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>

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
    </header>
  );
};
