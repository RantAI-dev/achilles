import React from 'react';
import { BookOpen, Bug, CheckSquare, Zap } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { TaskIssueType, TaskPriority, TaskStatus } from '../../types/achilles';

/** Status labels in sentence case, as the table and the board show them. */
export const STATUS_TEXT: Record<TaskStatus, string> = {
  triage: 'Triage',
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  declined: 'Declined',
};

/** Status colours come from the one accent palette (`cal-tone-*`), like every other colour in the app. */
export const STATUS_TONE_CLASS: Record<TaskStatus, string> = {
  triage: 'cal-tone-red',
  backlog: 'cal-tone-gray',
  todo: 'cal-tone-gray',
  in_progress: 'cal-tone-blue',
  in_review: 'cal-tone-purple',
  done: 'cal-tone-green',
  declined: 'cal-tone-red',
};

/** Workflow order, for sorting by status. */
export const STATUS_ORDER: TaskStatus[] = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'declined'];

/** A ring that fills as work moves on: empty, half, three quarters, a check; dashed while in triage. */
export const StatusIcon: React.FC<{ status: TaskStatus; className?: string }> = ({ status, className = 'h-3.5 w-3.5' }) => {
  if (status === 'done') {
    return (
      <svg viewBox="0 0 14 14" className={cn('shrink-0', className)} aria-hidden="true">
        <circle cx="7" cy="7" r="6.25" fill="currentColor" />
        <path d="M4.4 7.2 6.2 9 9.7 5.3" fill="none" stroke="var(--background)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 14 14" className={cn('shrink-0', className)} aria-hidden="true">
      <circle
        cx="7"
        cy="7"
        r="5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={status === 'triage' || status === 'backlog' ? '2.2 2' : undefined}
      />
      {status === 'in_progress' && <path d="M7 7V3.5A3.5 3.5 0 0 1 7 10.5Z" fill="currentColor" />}
      {status === 'in_review' && <path d="M7 7V3.5A3.5 3.5 0 1 1 3.5 7Z" fill="currentColor" />}
      {status === 'declined' && <path d="M5 5l4 4M9 5 5 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />}
    </svg>
  );
};

/** A soft pill without a border: a dot and the label in the tone's text colour. */
export const StatusBadge: React.FC<{ status: TaskStatus; className?: string }> = ({ status, className }) => (
  <span
    className={cn(
      STATUS_TONE_CLASS[status],
      'inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
      className
    )}
  >
    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
    <span className="truncate">{STATUS_TEXT[status]}</span>
  </span>
);

export const PRIORITY_TEXT: Record<TaskPriority, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
export const PRIORITY_RANK: Record<TaskPriority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

/** Signal bars for priority (one to three lit); urgent is a filled red square with "!". */
export const PriorityIcon: React.FC<{ priority: TaskPriority; className?: string }> = ({ priority, className = 'h-3.5 w-3.5' }) => {
  if (priority === 'urgent') {
    return (
      <svg viewBox="0 0 14 14" className={cn('cal-tone-red shrink-0', className)} aria-hidden="true">
        <rect x="1" y="1" width="12" height="12" rx="3" fill="var(--ce-bar)" />
        <rect x="6.25" y="3.5" width="1.5" height="4.5" rx=".75" fill="var(--badge-foreground)" />
        <circle cx="7" cy="10" r=".9" fill="var(--badge-foreground)" />
      </svg>
    );
  }
  const lit = { high: 3, medium: 2, low: 1 }[priority];
  return (
    <svg viewBox="0 0 14 14" className={cn('shrink-0', className)} aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <rect key={i} x={1.5 + i * 4} y={9 - i * 3} width="3" height={4 + i * 3} rx="1" fill="currentColor" opacity={i < lit ? 1 : 0.25} />
      ))}
    </svg>
  );
};

export const PriorityLabel: React.FC<{ priority: TaskPriority }> = ({ priority }) => (
  <span className="inline-flex items-center gap-1.5 text-[13px] text-fg-2">
    <PriorityIcon priority={priority} />
    {PRIORITY_TEXT[priority]}
  </span>
);

/** Story points with the unit in the right number: "1 pt", "3 pts". */
export const ptsText = (n: number) => `${n} ${n === 1 ? 'pt' : 'pts'}`;

export const TYPE_TEXT: Record<TaskIssueType, string> = { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug' };

const TYPE_ICON: Record<TaskIssueType, { Icon: React.FC<{ className?: string }>; tone: string }> = {
  epic: { Icon: Zap, tone: 'cal-tone-purple' },
  story: { Icon: BookOpen, tone: 'cal-tone-teal' },
  task: { Icon: CheckSquare, tone: 'cal-tone-blue' },
  bug: { Icon: Bug, tone: 'cal-tone-red' },
};

/** The issue type's icon in its accent colour. */
export const TypeIcon: React.FC<{ type?: TaskIssueType; className?: string }> = ({ type = 'task', className = 'h-3.5 w-3.5' }) => {
  const { Icon, tone } = TYPE_ICON[type];
  return (
    <span className={cn(tone, 'inline-flex shrink-0 text-[var(--ce-bar)]')} aria-hidden="true">
      <Icon className={className} />
    </span>
  );
};
