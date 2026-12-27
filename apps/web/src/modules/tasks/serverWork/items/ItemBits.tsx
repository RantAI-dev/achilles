import React from 'react';
import { AlarmClock, Lock } from 'lucide-react';
import { PersonAvatar } from '../../../../components/profile/PersonAvatar';
import { cn } from '../../../../lib/cn';
import { PRIORITY_TEXT, PriorityIcon, STATUS_TONE_CLASS } from '../../taskVisuals';
import { UnassignedChip } from '../../UnassignedMark';
import { WorkTypeIcon } from '../../registryWork/Visuals';
import {
  formatDateOnly,
  isOverdue,
  priorityLabel,
  statusForIcon,
  statusLabel,
  typeLabel,
} from './labels';
import type { PersonOption } from './people';
import { useUnknownName } from '../unknownName';

export const WorkType: React.FC<{ typeKey: string; iconOnly?: boolean; className?: string }> = ({
  typeKey,
  iconOnly = false,
  className,
}) => (
  <span
    title={iconOnly ? typeLabel(typeKey) : undefined}
    className={cn('inline-flex min-w-0 items-center gap-1.5 align-middle text-[13px] text-fg-2', iconOnly && 'shrink-0', className)}
  >
    <WorkTypeIcon kind={typeLabel(typeKey)} />
    <span className={iconOnly ? 'sr-only' : 'truncate'}>{typeLabel(typeKey)}</span>
  </span>
);

export const WorkStatusBadge: React.FC<{
  typeKey: string;
  category: string;
  className?: string;
}> = ({ typeKey, category, className }) => {
  const status = statusForIcon(category);
  return (
    <span
      className={cn(
        STATUS_TONE_CLASS[status],
        'inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
        className,
      )}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
      <span className="truncate">{statusLabel(typeKey, category)}</span>
    </span>
  );
};

export const PriorityBadge: React.FC<{ priority: string; className?: string }> = ({ priority, className }) => {
  if (priority !== 'urgent' && priority !== 'high' && priority !== 'medium' && priority !== 'low') {
    return <span className={cn('text-[13px] text-fg-2', className)}>{priorityLabel(priority)}</span>;
  }
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-[13px] text-fg-2', className)}>
      <PriorityIcon priority={priority} />
      {PRIORITY_TEXT[priority]}
    </span>
  );
};

export const PersonChip: React.FC<{ person: PersonOption | undefined; unassigned?: boolean; className?: string }> = ({
  person,
  unassigned = false,
  className,
}) => {
  const unknown = useUnknownName();
  if (!person) {
    if (unassigned) return <UnassignedChip className={className} />;
    return <span className={cn('truncate text-[13px] text-fg-3', className)}>{unknown}</span>;
  }
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2 text-[13px]', className)}>
      <PersonAvatar userId={person.id} name={person.name} size="xs" />
      <span className="truncate">{person.name}</span>
    </span>
  );
};

export const DueDate: React.FC<{ value: string | null | undefined; category: string; className?: string }> = ({
  value,
  category,
  className,
}) => {
  if (!value) return <span className={cn('text-fg-3', className)}>—</span>;
  const overdue = isOverdue(value, category);
  return (
    <span
      title={overdue ? 'Overdue' : undefined}
      className={cn(
        'whitespace-nowrap tabular-nums',
        overdue
          ? 'cal-tone-red font-medium text-[var(--ce-text)]'
          : 'text-fg-2',
        className,
      )}
    >
      {overdue && <AlarmClock className="mr-1 inline h-3 w-3 align-[-2px]" aria-hidden="true" />}
      {formatDateOnly(value)}
      {overdue && <span className="sr-only"> · overdue</span>}
    </span>
  );
};

export const BlockedLabel: React.FC<{ blocked: boolean; restricted?: boolean; className?: string }> = ({
  blocked,
  restricted = false,
  className,
}) => {
  if (!blocked && !restricted) return null;
  return (
    <span
      className={cn(
        'cal-tone-orange inline-flex items-center gap-1 text-xs font-medium text-[var(--ce-text)]',
        className,
      )}
    >
      <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
      {restricted && !blocked ? 'Restricted blockers' : 'Blocked'}
    </span>
  );
};

export const ListSkeleton: React.FC<{ label?: string }> = ({ label = 'Loading work' }) => (
  <div role="status" aria-busy="true" aria-label={label} className="space-y-2">
    <span className="sr-only">{label}…</span>
    {[0, 1, 2, 3, 4].map((row) => (
      <div key={row} className="h-11 animate-pulse rounded-md border border-border/70 bg-muted/30" />
    ))}
  </div>
);

export const DetailSkeleton: React.FC = () => (
  <div role="status" aria-busy="true" aria-label="Loading work details" className="space-y-3">
    <span className="sr-only">Loading work details…</span>
    <div className="h-6 w-2/3 animate-pulse rounded bg-muted" />
    <div className="h-9 w-full animate-pulse rounded bg-muted/70" />
    <div className="h-24 w-full animate-pulse rounded bg-muted/50" />
    <div className="h-9 w-1/2 animate-pulse rounded bg-muted/70" />
  </div>
);

export const InlineAlert: React.FC<{
  children: React.ReactNode;
  tone?: 'error' | 'info';
  className?: string;
}> = ({ children, tone = 'error', className }) => (
  <p
    role={tone === 'error' ? 'alert' : 'status'}
    className={cn(
      'rounded-md px-3 py-2 text-xs',
      tone === 'error'
        ? 'cal-tone-red bg-[var(--ce-bg)] text-[var(--ce-text)]'
        : 'cal-tone-blue bg-[var(--ce-bg)] text-[var(--ce-text)]',
      className,
    )}
  >
    {children}
  </p>
);
