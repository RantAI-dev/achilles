import React from 'react';
import type { UserProfile } from '../../../../types/achilles';
import { activeUsersOf } from './identity';
import { Badge } from './shared';

/** Who can be a member of a project. The server takes a guest there, not as lead or owner. */
export function projectMemberCandidates(users: readonly UserProfile[]): UserProfile[] {
  const guests = users
    .filter((user) => user.orgRole === 'guest')
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...activeUsersOf(users), ...guests];
}

export const GuestMark: React.FC<{ user: UserProfile }> = ({ user }) =>
  user.orgRole === 'guest' ? <Badge className="shrink-0">Guest</Badge> : null;

/** What choosing a guest does. Membership opens a private or owner-team project only, not a company one. */
export const GuestMemberNote: React.FC<{
  users: readonly UserProfile[];
  memberIds: readonly string[];
  visibility: string;
}> = ({ users, memberIds, visibility }) => {
  if (!users.some((user) => user.orgRole === 'guest' && memberIds.includes(user.id))) return null;
  return (
    <p role="status" className="text-xs text-fg-2">
      {visibility === 'company'
        ? 'A guest cannot see a company project, even as a member. Choose private or owner team visibility.'
        : 'A guest member will see this project and its work.'}
    </p>
  );
};
