import React from 'react';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import type { DocSession } from '../../../../lib/docSync/types';
import { useAchilles } from '../../../../store/AchillesContext';
import { syntheticUserProfile } from '../../../chat/chatHelpers';
import { useHere } from './useHere';

const SHOWN = 5;

export const WhoIsHere: React.FC<{ session: DocSession; selfId: string }> = ({ session, selfId }) => {
  const people = useHere(session, selfId);
  const { users } = useAchilles();
  if (people.length === 0) return null;
  const rest = people.length - SHOWN;
  return (
    <ul aria-label="Also here" className="flex shrink-0 items-center gap-1 md:gap-3">
      {people.slice(0, SHOWN).map(({ userId, name }) => (
        <li key={userId} className="flex items-center gap-1" title={name}>
          {/* The initials would be read before the name. */}
          <span aria-hidden="true" className="flex">
            <UserAvatar user={users.find((user) => user.id === userId) ?? syntheticUserProfile(userId, name)} size="xs" />
          </span>
          {/* A phone has no room for names beside the status line. */}
          <span className="sr-only md:not-sr-only md:max-w-24 md:truncate md:text-xs">{name}</span>
        </li>
      ))}
      {rest > 0 && (
        <li className="text-xs tabular-nums text-muted-foreground">
          <span aria-hidden="true">+{rest}</span>
          <span className="sr-only">
            and {rest} more {rest === 1 ? 'person' : 'people'}
          </span>
        </li>
      )}
    </ul>
  );
};
