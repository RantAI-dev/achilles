import React from 'react';
import {
  BookOpen,
  Bot,
  Bug,
  ClipboardList,
  Compass,
  PenLine,
  Receipt,
} from 'lucide-react';
import type { AgentAccentTone, AgentIconId } from '../../types/achilles';
import { cn } from '../../lib/cn';

const TONE_CLASSES: Record<AgentAccentTone, string> = {
  blue: 'bg-blue-500/[0.07] dark:bg-blue-500/[0.12] text-blue-700/85 dark:text-blue-300/90 border-blue-500/20',
  emerald: 'bg-emerald-500/[0.07] dark:bg-emerald-500/[0.12] text-emerald-700/85 dark:text-emerald-300/90 border-emerald-500/20',
  amber: 'bg-amber-500/[0.07] dark:bg-amber-500/[0.12] text-amber-700/85 dark:text-amber-300/90 border-amber-500/20',
  teal: 'bg-teal-500/[0.07] dark:bg-teal-500/[0.12] text-teal-700/85 dark:text-teal-300/90 border-teal-500/20',
  slate: 'bg-muted/60 text-foreground/75 border-border',
  rose: 'bg-rose-500/[0.07] dark:bg-rose-500/[0.12] text-rose-700/85 dark:text-rose-300/90 border-rose-500/20',
  sky: 'bg-sky-500/[0.07] dark:bg-sky-500/[0.12] text-sky-700/85 dark:text-sky-300/90 border-sky-500/20',
};

const SIZE_CLASSES = {
  xs: 'h-5 w-5 rounded-[5px]',
  sm: 'h-7 w-7 rounded-md',
  md: 'h-9 w-9 rounded-lg',
  lg: 'h-11 w-11 rounded-xl',
} as const;

const ICON_SIZE_CLASSES = {
  xs: 'h-3 w-3',
  sm: 'h-3.5 w-3.5',
  md: 'h-4 w-4',
  lg: 'h-5 w-5',
} as const;

export interface AgentAvatarProps {
  icon: AgentIconId;
  tone: AgentAccentTone;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

export const AgentAvatar: React.FC<AgentAvatarProps> = ({
  icon,
  tone,
  size = 'md',
  className,
}) => {
  const IconComp =
    icon === 'book-open'
      ? BookOpen
      : icon === 'clipboard-list'
        ? ClipboardList
        : icon === 'bug'
          ? Bug
          : icon === 'receipt'
            ? Receipt
            : icon === 'pen-line'
              ? PenLine
              : icon === 'compass'
                ? Compass
                : Bot;

  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center border',
        TONE_CLASSES[tone] ?? TONE_CLASSES.blue,
        SIZE_CLASSES[size],
        className
      )}
    >
      <IconComp className={ICON_SIZE_CLASSES[size]} />
    </span>
  );
};
