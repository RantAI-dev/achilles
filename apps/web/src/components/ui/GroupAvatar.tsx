import React from 'react';
import { Lock } from 'lucide-react';
import { cn } from '../../lib/cn';

const GROUP_TONES = [
  'bg-sky-600/15 text-sky-700 border-sky-600/20 dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-400/25',
  'bg-emerald-600/15 text-emerald-700 border-emerald-600/20 dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-400/25',
  'bg-amber-600/15 text-amber-700 border-amber-600/20 dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-400/25',
  'bg-teal-600/15 text-teal-700 border-teal-600/20 dark:bg-teal-500/20 dark:text-teal-300 dark:border-teal-400/25',
  'bg-rose-600/15 text-rose-700 border-rose-600/20 dark:bg-rose-500/20 dark:text-rose-300 dark:border-rose-400/25',
  'bg-slate-600/15 text-slate-700 border-slate-600/20 dark:bg-slate-500/20 dark:text-slate-300 dark:border-slate-400/25',
];

function getGroupInitials(name: string): string {
  const cleaned = name.replace(/^#/, '').trim();
  if (!cleaned) return 'GR';
  const words = cleaned.split(/[\s-_]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function getToneClass(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return GROUP_TONES[hash % GROUP_TONES.length];
}

interface GroupAvatarProps {
  name: string;
  id?: string;
  isPrivate?: boolean;
  size?: 'xs' | 'sm' | 'md';
  active?: boolean;
  className?: string;
}

export const GroupAvatar: React.FC<GroupAvatarProps> = ({
  name,
  id,
  isPrivate = false,
  size = 'sm',
  active = false,
  className,
}) => {
  const dims =
    size === 'xs'
      ? 'h-6 w-6 text-[10px] rounded-md'
      : size === 'sm'
        ? 'h-7 w-7 text-[11px] rounded-lg'
        : 'h-9 w-9 text-xs rounded-lg';

  const initials = getGroupInitials(name);
  const tone = active
    ? 'bg-primary/15 text-primary border-primary/30'
    : getToneClass(id ?? name);

  return (
    <div className={cn('relative inline-flex shrink-0', className)}>
      <div
        className={cn(
          dims,
          tone,
          'inline-flex items-center justify-center border font-semibold tracking-tight select-none'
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
