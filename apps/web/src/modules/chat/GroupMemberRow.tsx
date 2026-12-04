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
  actions: GroupMemberAction[];
  onAction: (action: GroupMemberAction) => void;
}

/** One roster line in Group info: avatar, name, role and status badges, and the member menu. */
export const GroupMemberRow: React.FC<GroupMemberRowProps> = ({
  member,
  displayName,
  profile,
  isSelf,
  actions,
  onAction,
}) => {
  return (
    <li className="flex items-center gap-2.5 rounded-md px-2 py-2 hover:bg-accent/50">
      <UserAvatar user={profile} size="md" showPresence />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <p className="text-sm font-medium text-foreground truncate max-w-full">
            {displayName}
            {isSelf && <span className="text-muted-foreground font-normal"> (you)</span>}
          </p>
          {member.role === 'owner' && (
            <span className={`${BADGE} bg-primary/10 text-primary`}>Owner</span>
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
