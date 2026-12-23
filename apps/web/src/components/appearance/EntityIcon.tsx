import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { type Appearance, isAppearanceColor, isEmoji } from '../../lib/appearance';
import { cn } from '../../lib/cn';
import { appearanceIcon } from './iconSet';

/** How a team, a department or a group looks: an icon or an emoji, and one of the accent tones. */
export interface EntityVisual {
  Icon: LucideIcon;
  /** Drawn instead of the icon. */
  emoji?: string;
  /** A `cal-tone-*` class; without one the icon takes the colour of the text around it. */
  tone?: string;
}

/** The automatic look with whatever people picked on top. An icon name this version does not know is skipped. */
export function pickedVisual<V extends EntityVisual>(auto: V, picked?: Appearance | null): V {
  const { icon, color } = picked ?? {};
  return {
    ...auto,
    ...(icon && isEmoji(icon) ? { emoji: icon } : {}),
    Icon: (icon && appearanceIcon(icon)) || auto.Icon,
    tone: color && isAppearanceColor(color) ? `cal-tone-${color}` : auto.tone,
  };
}

const Glyph: React.FC<{ visual: EntityVisual; className: string }> = ({ visual: { Icon, emoji }, className }) =>
  emoji ? (
    // Clipped to the icon's box, so an emoji the system draws wide or as two never moves the name.
    <span className={cn(className, 'grid place-items-center overflow-hidden text-[13px] leading-none')}>{emoji}</span>
  ) : (
    <Icon className={className} />
  );

/** The icon in its own colour, for menus and rows of text. */
export const EntityIcon: React.FC<{ visual: EntityVisual; className?: string }> = ({ visual, className = 'h-4 w-4' }) => (
  <span className={cn('inline-flex shrink-0', visual.tone ? [visual.tone, 'text-[var(--ce-mark)]'] : 'opacity-80')} aria-hidden="true">
    <Glyph visual={visual} className={className} />
  </span>
);

/** The same icon on its tint, for page headers and rows that lead with it. */
export const EntityTile: React.FC<{ visual: EntityVisual; className?: string }> = ({ visual, className }) => (
  <span
    aria-hidden="true"
    className={cn(
      visual.tone ?? 'cal-tone-gray',
      'grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-[var(--ce-bg)] text-[var(--ce-text)]',
      className
    )}
  >
    <Glyph visual={visual} className="h-4 w-4" />
  </span>
);
