import React, { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ArrowLeft, UserPlus, Users, X } from 'lucide-react';
import type { Conversation, Member } from '../../api/clients/chat';
import { formatMutationError } from '../../api/errors';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { HistoryVisibilitySetting } from './HistoryVisibilitySetting';
import type { UserProfile } from '../../types/achilles';
import { useRoomArchived } from './ArchivedRoom';
import { buildMemberDisplayProfile, conversationDisplayName } from './chatHelpers';
import { GroupMemberRow } from './GroupMemberRow';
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
  onClose: () => void;
}

/**
 * Right-side Group info panel: the roster with roles and the member menu. Covers the room below 768px
 * with a Back button; Escape closes it before the room.
 */
export const GroupInfoPanel: React.FC<GroupInfoPanelProps> = ({
  conversation,
  members,
  usersById,
  currentUserId,
  currentOrgRole = 'member',
  isGuest,
  onAddMembers,
  onClose,
}) => {
  const groupName = conversationDisplayName(conversation);
  const sorted = useMemo(() => sortGroupMembers(members), [members]);
  const caller = members.find((m) => m.userId === currentUserId);
  const callerIsGuest = caller?.isGuest ?? isGuest;
  // Adding members is a write the archived room refuses; removal and role changes stay allowed.
  const archived = useRoomArchived();
  // W2-13: the history setting is a channel's; owners and admins change it while the room is live.
  const canEditHistory = !archived && (caller?.role === 'owner' || caller?.role === 'admin');
  const actionsFor = (member: Member): GroupMemberAction[] => {
    const byRole = memberActionsFor(caller, member);
    if (byRole.length > 0) return byRole;
    return guestOrgActionsFor(conversation.isExternal, conversation.createdBy, currentOrgRole, members, caller, member);
  };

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
      aria-label="Group info"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="absolute inset-0 z-20 md:static md:inset-auto md:z-auto md:w-[360px] lg:w-[400px] md:border-l md:border-border bg-background flex flex-col shrink-0 outline-none"
    >
      <div className="h-14 px-3 md:px-4 border-b border-border bg-card flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Button
            variant="ghost"
            size="iconSm"
            aria-label="Back"
            onClick={onClose}
            className="md:hidden shrink-0"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <Users className="h-4 w-4 text-muted-foreground shrink-0 hidden md:block" />
          <h2 className="text-sm font-semibold text-foreground truncate">Group info</h2>
        </div>
        <Tooltip content="Close group info">
          <Button
            variant="ghost"
            size="iconSm"
            aria-label="Close group info"
            onClick={onClose}
            className="hidden md:inline-flex shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </Tooltip>
      </div>

      <div className="px-4 py-4 border-b border-border space-y-3 shrink-0">
        <div className="min-w-0">
          <p className="text-base font-semibold tracking-[-0.02em] text-foreground truncate">{groupName}</p>
          <p className="text-xs text-muted-foreground tabular-nums">
            {members.length} {members.length === 1 ? 'member' : 'members'}
          </p>
        </div>
        {!callerIsGuest && !archived && (
          <Button variant="outline" size="sm" onClick={onAddMembers} className="w-full justify-center">
            <UserPlus className="h-3.5 w-3.5" />
            Add members
          </Button>
        )}
        {conversation.kind === 'channel' && (
          <HistoryVisibilitySetting conversation={conversation} canEdit={canEditHistory} />
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        <ul aria-label="Members" className="space-y-0.5">
          {sorted.map((member) => {
            const { displayName, profile } = buildMemberDisplayProfile(member.userId, member, usersById);
            return (
              <GroupMemberRow
                key={member.userId}
                member={member}
                displayName={displayName}
                profile={profile}
                isSelf={member.userId === currentUserId}
                actions={actionsFor(member)}
                onAction={(action) => handleAction(member, action)}
              />
            );
          })}
        </ul>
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
