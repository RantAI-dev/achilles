import React from 'react';
import type { PresenceStatus, UserProfile } from '../../types/achilles';
import { cn } from '../../lib/cn';
import { toneClass, toneForColor } from '../../lib/calendarTone';

export const STATUS_DOT: Record<PresenceStatus, string> = {
  available: 'bg-emerald-500',
  in_meeting: 'bg-sky-500',
  busy: 'bg-rose-500',
  ooo: 'bg-slate-400',
};

export const STATUS_LABELS: Record<PresenceStatus, string> = {
  available: 'Available',
  in_meeting: 'In a Meeting',
  busy: 'Busy',
  ooo: 'Out of Office',
};

/** Initials colour for a solid avatar fill: a deep shade of the same hue on bright fills,
 *  white on deep ones, whichever reads better (WCAG contrast). */
function initialsColor(hex: string): string | undefined {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return undefined;
  const n = parseInt(m[1], 16);
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  const onWhite = 1.05 / (lum + 0.05);
  // The deep shade sits near 2% luminance, so compare against that.
  const onDeep = (lum + 0.05) / 0.07;
  return onDeep > onWhite ? `color-mix(in oklab, ${hex} 28%, #000)` : undefined;
}

interface UserAvatarProps {
  user: UserProfile;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showPresence?: boolean;
  className?: string;
}

export const UserAvatar: React.FC<UserAvatarProps> = ({
  user,
  size = 'sm',
  showPresence = false,
  className,
}) => {
  const dims =
    size === 'xs'
      ? 'h-5 w-5 text-[10px]'
      : size === 'sm'
        ? 'h-7 w-7 text-[11px]'
        : size === 'md'
          ? 'h-9 w-9 text-xs'
          : 'h-11 w-11 text-sm';

  const dotDims = size === 'xs' || size === 'sm' ? 'h-2 w-2' : 'h-2.5 w-2.5';
  const isHex = user.avatarColor.startsWith('#') || user.avatarColor.startsWith('oklch') || user.avatarColor.startsWith('rgb');

  return (
    <div className={cn('relative inline-flex shrink-0', className)}>
      <div
        className={cn(
          dims,
          !isHex && user.avatarColor,
          isHex && toneClass(toneForColor(user.avatarColor, user.id)),
          'user-avatar inline-flex items-center justify-center rounded-full font-semibold text-white tracking-tight select-none'
        )}
        style={
          isHex
            ? ({
                '--av': user.avatarColor,
                '--av-ink': initialsColor(user.avatarColor) ?? '#ffffff',
                backgroundColor: 'var(--av-fill, var(--av))',
                color: 'var(--av-text, var(--av-ink))',
              } as React.CSSProperties)
            : undefined
        }
        title={`${user.name} · ${user.role}`}
      >
        {user.initials}
      </div>
      {showPresence && (
        <span
          className={cn(
            'absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-background',
            dotDims,
            STATUS_DOT[user.status]
          )}
          title={STATUS_LABELS[user.status]}
        />
      )}
    </div>
  );
};
