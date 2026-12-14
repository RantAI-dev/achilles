import React from 'react';
import type { Member } from '../../api/clients/chat';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { MemberActionsMenu } from './MemberActionsMenu';
import type { GroupMemberAction } from './groupPermissions';

const BADGE = 'inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium leading-none shrink-0';

interface GroupMemberRowProps {
  member: Member;
  displayName: string;
  profile: UserProfile;
  isSelf: boolean;
  showPresence: boolean;
  actions: GroupMemberAction[];
  onAction: (action: GroupMemberAction) => void;
}

/** One roster line in Details: avatar, name, role and status badges, and the member menu. */
export const GroupMemberRow: React.FC<GroupMemberRowProps> = ({
  member,
  displayName,
  profile,
  isSelf,
  showPresence,
  actions,
  onAction,
}) => {
  return (
    <li className="flex items-center gap-2.5 rounded-[9px] px-2 py-1.5 max-md:py-2 max-md:gap-3 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-muted">
      <UserAvatar
        user={profile}
        showPresence={showPresence}
        className="[&>div:first-child]:h-8 [&>div:first-child]:w-8 max-md:[&>div:first-child]:h-10 max-md:[&>div:first-child]:w-10"
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <p className="text-sm max-md:text-base text-foreground truncate max-w-full">
            {displayName}
            {isSelf && <span className="text-muted-foreground font-normal"> (you)</span>}
          </p>
          {member.role === 'owner' && (
            <span className={`${BADGE} bg-muted text-muted-foreground`}>Owner</span>
          )}
          {member.role === 'admin' && (
            <span className={`${BADGE} bg-sky-500/10 text-sky-700 dark:text-sky-300`}>Admin</span>
          )}
          {member.isExternal && (
            <span className={`${BADGE} bg-amber-500/10 text-amber-700 dark:text-amber-300`}>External</span>
          )}
          {member.isGuest && <span className={`${BADGE} bg-muted text-muted-foreground`}>Guest</span>}
          {!member.isActive && (
            <span className={`${BADGE} bg-rose-500/10 text-rose-700 dark:text-rose-300`}>Deactivated</span>
          )}
        </div>
      </div>
      {actions.length > 0 && (
        <MemberActionsMenu memberName={displayName} actions={actions} onAction={onAction} />
      )}
    </li>
  );
};
