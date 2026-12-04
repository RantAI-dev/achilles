import React from 'react';
import { useAchilles } from '../../store/AchillesContext';
import { cn } from '../../lib/cn';
import { UserAvatar } from '../ui/UserAvatar';

interface PersonAvatarProps {
  userId: string;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
  /** Shows the presence dot when the shell knows this person's status. */
  showPresence?: boolean;
}

/**
 * The shared avatar for a directory person. The colour and initials come from the shell's user list,
 * which the directory sync keeps in step with the API; a person missing from that list gets a neutral
 * circle with initials from the name instead of another person's colour.
 */
export const PersonAvatar: React.FC<PersonAvatarProps> = ({ userId, name, size = 'sm', className, showPresence }) => {
  const { users } = useAchilles();
  const user = users.find((u) => u.id === userId);
  if (user) return <UserAvatar user={user} size={size} className={className} showPresence={showPresence} />;

  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
  const dims = size === 'xs' ? 'h-5 w-5 text-[10px]' : size === 'sm' ? 'h-7 w-7 text-[11px]' : size === 'md' ? 'h-9 w-9 text-xs' : 'h-11 w-11 text-sm';
  return (
    <div
      className={cn(
        dims,
        'inline-flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground select-none',
        className
      )}
      aria-hidden
    >
      {initials}
    </div>
  );
};
