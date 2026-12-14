import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { UserPlus, X } from 'lucide-react';
import type { Conversation, Member, Message } from '../../api/clients/chat';
import { useAccess } from '../../api/AccessProvider';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { HistoryVisibilitySetting } from './HistoryVisibilitySetting';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import type { UserProfile } from '../../types/achilles';
import { PhoneDetailsHero } from './PhoneDetailsHero';
import { PHONE_BAR_CLEAR } from './phoneRoom';
import { PhoneRoomBar } from './PhoneRoomBar';
import { RoomActionRows, type RoomActionsProps } from './RoomActions';
import { useRoomArchived } from './ArchivedRoom';
import {
  buildMemberDisplayProfile,
  buildPeerUserProfile,
  conversationDisplayName,
  createConversationNameLookup,
} from './chatHelpers';
import { GroupMemberRow } from './GroupMemberRow';
import { DetailsPins } from './DetailsPins';
import { MemberConfirmDialog, type MemberConfirmRequest } from './MemberConfirmDialog';
import {
  guestOrgActionsFor,
  memberActionsFor,
  sortGroupMembers,
  type GroupMemberAction,
} from './groupPermissions';
import {
  useRemoveMember,
  useSetMemberRole,
  useTransferOwnership,
} from './state/useGroupMembers';

export interface GroupInfoPanelProps {
  conversation: Conversation;
  members: readonly Member[];
  usersById: Map<string, UserProfile>;
  currentUserId: string;
  /** The viewer's role in the org of their session. */
  currentOrgRole?: string;
  isGuest: boolean;
  onAddMembers: () => void;
  /** Shown as rows at the end on a phone; a desktop has them in the header's menu. */
  roomActions?: RoomActionsProps;
  onClose: () => void;
  pins?: readonly Message[];
  timeZone?: string;
  onJump?: (messageId: string) => void;
  /** Opens the full pinned list. */
  onShowAllPins?: () => void;
  pinsFailed?: boolean;
  onRetryPins?: () => void;
}

/**
 * The Details panel: what the room is, its pinned messages and, for a group, the roster
 * with roles and the member menu. Escape closes it before the room.
 */
export const GroupInfoPanel: React.FC<GroupInfoPanelProps> = ({
  conversation,
  members,
  usersById,
  currentUserId,
  currentOrgRole = 'member',
  isGuest,
  onAddMembers,
  roomActions,
  onClose,
  pins = [],
  timeZone = 'UTC',
  onJump,
  onShowAllPins,
  pinsFailed = false,
  onRetryPins,
}) => {
  const groupName = conversationDisplayName(conversation);
  const isGroup = conversation.kind === 'channel';
  const peer = isGroup ? null : buildPeerUserProfile(conversation, usersById);
  const nameOf = useMemo(() => createConversationNameLookup(members, usersById), [members, usersById]);
  const sorted = useMemo(() => sortGroupMembers(members), [members]);
  const caller = members.find((m) => m.userId === currentUserId);
  const callerIsGuest = caller?.isGuest ?? isGuest;
  // Adding members is a write the archived room refuses; removal and role changes stay allowed.
  const archived = useRoomArchived();
  // Presence is a feature the org can switch off; then no dot shows anywhere in Details.
  const showPresence = useAccess().canAccess('presence');
  // W2-13: the history setting is a channel's; owners and admins change it while the room is live.
  const canEditHistory = !archived && (caller?.role === 'owner' || caller?.role === 'admin');
  const actionsFor = (member: Member): GroupMemberAction[] => {
    const byRole = memberActionsFor(caller, member);
    if (byRole.length > 0) return byRole;
    return guestOrgActionsFor(conversation.isExternal, conversation.createdBy, currentOrgRole, members, caller, member);
  };

  const isPhone = useIsPhone();
  const [confirm, setConfirm] = useState<MemberConfirmRequest | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);
  const removeMember = useRemoveMember(conversation.id);
  const setRole = useSetMemberRole(conversation.id);
  const transfer = useTransferOwnership(conversation.id);

  const applyRole = async (member: Member, role: 'admin' | 'member', message: string) => {
    try {
      await setRole.mutateAsync({ userId: member.userId, role });
      toast.success(message);
    } catch (err) {
      toast.error(formatMutationError(err));
    }
  };

  const handleAction = (member: Member, action: GroupMemberAction) => {
    const name = member.displayName;
    if (action === 'make_admin') void applyRole(member, 'admin', `${name} is now an admin`);
    else if (action === 'remove_admin') void applyRole(member, 'member', `${name} is no longer an admin`);
    else if (action === 'transfer_ownership') setConfirm({ kind: 'transfer', member });
    else setConfirm({ kind: 'remove', member });
  };

  const handleConfirm = async (request: MemberConfirmRequest) => {
    const name = request.member.displayName;
    setConfirmPending(true);
    try {
      if (request.kind === 'remove') {
        await removeMember.mutateAsync(request.member.userId);
        toast.success(`${name} was removed from ${groupName}`);
      } else {
        await transfer.mutateAsync(request.member.userId);
        toast.success(`${name} is now the owner of ${groupName}`);
      }
      setConfirm(null);
    } catch (err) {
      toast.error(formatMutationError(err));
      setConfirm(null);
    } finally {
      setConfirmPending(false);
    }
  };

  // Escape inside a menu or dialog belongs to that overlay; it bubbles here through the portal.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented || confirm) return;
    if (e.target instanceof Element && e.target.closest('[role="menu"], [role="dialog"], [role="alertdialog"]')) return;
    e.stopPropagation();
    onClose();
  };

  return (
    <aside
      aria-label="Details"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex h-full flex-col outline-none"
    >
      {isPhone ? (
        <PhoneRoomBar backLabel="Back" onBack={onClose} />
      ) : (
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border pl-4 pr-2">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">Details</h2>
          <Tooltip content="Close details">
            <Button
              variant="ghost"
              size="iconSm"
              aria-label="Close details"
              onClick={onClose}
              className="shrink-0"
            >
              <X className="h-4 w-4" />
            </Button>
          </Tooltip>
        </div>
      )}

      <div className={cn('min-h-0 flex-1 space-y-5 overflow-y-auto p-4 max-md:space-y-6 max-md:pb-[max(env(safe-area-inset-bottom),28px)]', PHONE_BAR_CLEAR)}>
        {isPhone ? (
          <PhoneDetailsHero
            conversation={conversation}
            name={groupName}
            peer={peer}
            memberCount={members.length}
            showPresence={showPresence}
            onAddMembers={isGroup && !callerIsGuest && !archived ? onAddMembers : undefined}
          />
        ) : (
          <div>
            <div className="flex items-center gap-3">
              {peer ? (
                <UserAvatar user={peer} size="md" showPresence={showPresence} />
              ) : (
                <GroupAvatar name={groupName} id={conversation.id} size="md" />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-foreground">{groupName}</p>
                <p className="truncate text-[13px] text-muted-foreground tabular-nums">
                  {peer ? peer.role : `${members.length} ${members.length === 1 ? 'member' : 'members'}`}
                </p>
              </div>
            </div>
            {conversation.description && (
              <p className="mt-2 text-sm text-muted-foreground">{conversation.description}</p>
            )}
          </div>
        )}

        <DetailsPins
          pins={pins}
          nameOf={nameOf}
          timeZone={timeZone}
          onJump={onJump}
          onShowAll={onShowAllPins}
          canManage={!callerIsGuest && !archived}
          failed={pinsFailed}
          onRetry={onRetryPins}
        />

        {isGroup && (
          <section>
            <h3 className="mb-1.5 text-[13px] font-medium text-muted-foreground">Members</h3>
            <ul aria-label="Members" className="-mx-2">
              {sorted.map((member) => {
                const { displayName, profile } = buildMemberDisplayProfile(member.userId, member, usersById);
                return (
                  <GroupMemberRow
                    key={member.userId}
                    member={member}
                    displayName={displayName}
                    profile={profile}
                    isSelf={member.userId === currentUserId}
                    showPresence={showPresence}
                    actions={actionsFor(member)}
                    onAction={(action) => handleAction(member, action)}
                  />
                );
              })}
            </ul>
            {!isPhone && !callerIsGuest && !archived && (
              <button
                type="button"
                onClick={onAddMembers}
                className="-mx-2 flex w-[calc(100%+16px)] cursor-pointer items-center gap-2.5 rounded-[9px] px-2 py-1.5 text-sm text-muted-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted [@media(hover:hover)_and_(pointer:fine)]:hover:text-foreground"
              >
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-muted">
                  <UserPlus className="h-4 w-4" />
                </span>
                Add members
              </button>
            )}
          </section>
        )}

        {isGroup && <HistoryVisibilitySetting conversation={conversation} canEdit={canEditHistory} />}

        {isPhone && roomActions && <RoomActionRows {...roomActions} />}
      </div>

      <MemberConfirmDialog
        request={confirm}
        groupName={groupName}
        pending={confirmPending}
        onConfirm={(request) => void handleConfirm(request)}
        onOpenChange={(open) => {
          if (!open && !confirmPending) setConfirm(null);
        }}
      />
    </aside>
  );
};
