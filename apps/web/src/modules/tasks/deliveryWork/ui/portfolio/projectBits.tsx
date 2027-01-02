import React from 'react';
import { Flag, FolderKanban } from 'lucide-react';
import { cn } from '../../../../../lib/cn';
import type { TaskProject } from '../../../../../types/achilles';
import { formatDate } from '../../dates';

const DAY = 864e5;
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** "14 days left", "Tomorrow", "3 days late": how far the target is from today. */
export function targetDistance(target: string, today: string): string {
  const n = days(today, target);
  if (n < 0) return `${-n} ${n === -1 ? 'day' : 'days'} late`;
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  return `${n} days left`;
}

/** Dates near today read as words; the rest as "Dec 15". */
export function shortTarget(target: string, today: string): string {
  const n = days(today, target);
  return n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : formatDate(target);
}

/** The project's color as a soft tile with a folder glyph, the same mark in every view. */
export const ProjectTile: React.FC<{ project: TaskProject; size?: 'xs' | 'sm' | 'md'; className?: string }> = ({
  project,
  size = 'sm',
  className,
}) => (
  <span
    aria-hidden="true"
    className={cn(
      'grid shrink-0 place-items-center',
      size === 'xs' ? 'h-5 w-5 rounded-[5px]' : size === 'sm' ? 'h-7 w-7 rounded-md' : 'h-9 w-9 rounded-lg',
      className
    )}
    style={{ backgroundColor: `color-mix(in oklab, ${project.color} 16%, var(--background))`, color: project.color }}
  >
    <FolderKanban className={size === 'xs' ? 'h-3 w-3' : size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
  </span>
);

/** Share of deliverables done, as a thin ring in the project's color. */
export const ProgressRing: React.FC<{ done: number; total: number; color: string; size?: number }> = ({
  done,
  total,
  color,
  size = 30,
}) => {
  const r = size / 2 - 2.5;
  const c = 2 * Math.PI * r;
  const share = total ? done / total : 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0 -rotate-90" aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--border)" strokeWidth={3} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={3}
        strokeLinecap="round"
        strokeDasharray={`${Math.max(share * c, share > 0 ? 0.01 : 0)} ${c}`}
        className="transition-[stroke-dasharray] duration-500 ease-out motion-reduce:transition-none"
      />
    </svg>
  );
};

/** The target date as a quiet chip with a flag; red once it has passed. */
export const TargetChip: React.FC<{ target: string; today: string }> = ({ target, today }) => {
  const late = target < today;
  return (
    <span
      className={cn(
        'inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-hover px-1.5 text-xs tabular-nums',
        late ? 'text-[var(--ce-text)] cal-tone-red' : 'text-fg-2'
      )}
      title={formatDate(target)}
    >
      <Flag className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{shortTarget(target, today)}</span>
    </span>
  );
};
