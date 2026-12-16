import React, { useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { toast } from 'sonner';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Globe,
  LogOut,
  MoreHorizontal,
  Pin,
  ShieldCheck,
  Trash2,
  Users,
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
import { chatFeatures } from './chatFeatures';
import { buildPeerUserProfile, conversationDisplayName } from './chatHelpers';
import { ArchiveConfirmDialog } from './ArchiveConfirmDialog';
import { DissolveConfirmDialog } from './DissolveConfirmDialog';
import { OwnerLeaveDialog } from './OwnerLeaveDialog';
import { eligibleSuccessors } from './groupPermissions';

interface ConversationHeaderProps {
  conversation: Conversation;
  memberCount: number;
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
  pinnedCount?: number;
  pinsOpen?: boolean;
  onTogglePins?: () => void;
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
  memberCount,
  usersById,
  onBack,
  onOpenGroupInfo,
  groupInfoOpen = false,
  members = [],
  membersLoaded = true,
  currentUserId,
  onLeave,
  pinnedCount = 0,
  pinsOpen = false,
  onTogglePins,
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
  const showLeaveMenu = Boolean(onLeave) && conversation.kind === 'channel';
  const archived = conversation.archivedAt !== null;
  const showArchiveItem = canArchive && conversation.kind === 'channel';
  const showDissolveItem = canDissolve && conversation.kind === 'channel';
  const showOptionsMenu = showLeaveMenu || showArchiveItem || showDissolveItem;
  const avatar =
    conversation.kind === 'channel' ? (
      <GroupAvatar name={title} id={conversation.id} size="sm" />
    ) : peerProfile ? (
      <UserAvatar user={peerProfile} size="sm" showPresence />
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
    <header className="h-14 px-3 md:px-6 border-b border-border bg-card flex items-center justify-between gap-2 md:gap-3 shrink-0">
      <div className="flex flex-1 items-center gap-2 md:gap-2.5 min-w-0">
        <Tooltip content="Back to conversations">
          <Button
            variant="ghost"
            size="iconSm"
            aria-label="Back to conversations"
            onClick={onBack}
            className="shrink-0"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Tooltip>

        {/* Below sm the avatar goes, so the title gets the width a 390 px phone leaves. */}
        {avatar && (
          <div data-testid="room-header-avatar" className="max-sm:hidden shrink-0">
            {avatar}
          </div>
        )}
        <h1 className="min-w-0 text-base md:text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
          {title}
        </h1>
        {conversation.kind === 'ext_dm' ? (
          <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <Globe className="h-3.5 w-3.5" />
            External Contact
          </span>
        ) : conversation.isExternal ? (
          <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <Globe className="h-3.5 w-3.5" />
            External
          </span>
        ) : conversation.hasExternalGuests ? (
          <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
            <Globe className="h-3.5 w-3.5" />
            External Guest
          </span>
        ) : (
          <span className="hidden md:inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
            <ShieldCheck className="h-3.5 w-3.5 text-primary" />
            Internal Only
          </span>
        )}
        {conversation.description && (
          <span className="hidden xl:inline text-xs text-muted-foreground truncate">
            · {conversation.description}
          </span>
        )}
      </div>

      <div className="flex items-center gap-1 md:gap-2 shrink-0">
        <CallButtons conversation={conversation} />
        {chatFeatures.pins && (
          <Tooltip content={pinsOpen ? 'Hide pinned messages' : 'Pinned messages'}>
            <Button
              variant={pinsOpen ? 'secondary' : 'outline'}
              size="sm"
              aria-label={pinnedCount > 0 ? `Pinned messages (${pinnedCount})` : 'Pinned messages'}
              aria-pressed={pinsOpen}
              onClick={onTogglePins}
            >
              <Pin className="h-3.5 w-3.5" />
              {pinnedCount > 0 && <span className="tabular-nums">{pinnedCount}</span>}
            </Button>
          </Tooltip>
        )}

        {conversation.kind === 'channel' ? (
          <Tooltip content="Group info">
            <Button
              variant={groupInfoOpen ? 'secondary' : 'outline'}
              size="sm"
              aria-label="Group info"
              aria-pressed={groupInfoOpen}
              onClick={onOpenGroupInfo}
            >
              <Users className="h-3.5 w-3.5" />
              <span className="tabular-nums">{memberCount}</span>
            </Button>
          </Tooltip>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 h-8 text-xs text-muted-foreground tabular-nums">
            <Users className="h-3.5 w-3.5" />
            {memberCount}
          </span>
        )}

        {showOptionsMenu && (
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
        )}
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
