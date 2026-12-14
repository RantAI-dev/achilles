import React from 'react';
import { Lock } from 'lucide-react';
import { toneClass, toneForSeed } from '../../lib/calendarTone';
import { cn } from '../../lib/cn';
import { groupInitials } from '../../lib/initials';

function getGroupInitials(name: string): string {
  return groupInitials(name);
}

interface GroupAvatarProps {
  name: string;
  id?: string;
  isPrivate?: boolean;
  size?: 'xs' | 'sm' | 'md';
  className?: string;
}

export const GroupAvatar: React.FC<GroupAvatarProps> = ({
  name,
  id,
  isPrivate = false,
  size = 'sm',
  className,
}) => {
  const dims =
    size === 'xs'
      ? 'h-6 w-6 text-[10px] rounded-md'
      : size === 'sm'
        ? 'h-7 w-7 text-[11px] rounded-[9px]'
        : 'h-9 w-9 text-xs rounded-[11px]';

  const initials = getGroupInitials(name);

  return (
    <div className={cn('relative inline-flex shrink-0', className)}>
      <div
        className={cn(
          dims,
          toneClass(toneForSeed(id ?? name)),
          'user-avatar inline-flex items-center justify-center bg-[var(--av-fill,var(--ce-bg))] text-[var(--av-text,var(--ce-text))] font-semibold tracking-tight select-none'
        )}
        title={isPrivate ? `${name} (Private Group)` : name}
      >
        {initials}
      </div>
      {isPrivate && (
        <span
          className="absolute -right-1 -bottom-1 h-3.5 w-3.5 rounded-full bg-background border border-border text-muted-foreground inline-flex items-center justify-center"
          title="Private group"
        >
          <Lock className="h-2 w-2" />
        </span>
      )}
    </div>
  );
};
