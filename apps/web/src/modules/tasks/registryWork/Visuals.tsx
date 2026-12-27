import React from 'react';
import {
  BadgeCheck,
  BookOpen,
  BriefcaseBusiness,
  Bug,
  CheckSquare,
  Inbox,
  Megaphone,
  Shapes,
  Zap,
} from 'lucide-react';
import { cn } from '../../../lib/cn';
import type { TaskItem, UserProfile } from '../../../types/achilles';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import {
  PRIORITY_TEXT,
  PriorityIcon,
  STATUS_TONE_CLASS,
} from '../taskVisuals';
import { UnassignedChip } from '../UnassignedMark';
import { stageLabel } from './workflow';
import type { CustomWorkType } from './types';

const ICONS: Record<string, { Icon: React.FC<{ className?: string }>; tone: string }> = {
  Epic: { Icon: Zap, tone: 'cal-tone-purple' },
  Story: { Icon: BookOpen, tone: 'cal-tone-teal' },
  Task: { Icon: CheckSquare, tone: 'cal-tone-blue' },
  Bug: { Icon: Bug, tone: 'cal-tone-red' },
  Content: { Icon: Megaphone, tone: 'cal-tone-pink' },
  Proposal: { Icon: BriefcaseBusiness, tone: 'cal-tone-orange' },
  Approval: { Icon: BadgeCheck, tone: 'cal-tone-orange' },
  Request: { Icon: Inbox, tone: 'cal-tone-teal' },
};

export const WorkTypeIcon: React.FC<{ kind: string; className?: string }> = ({ kind, className = 'h-3.5 w-3.5' }) => {
  const { Icon, tone } = ICONS[kind] ?? { Icon: Shapes, tone: 'cal-tone-gray' };
  return (
    <span className={cn(tone, 'inline-flex shrink-0 text-[var(--ce-bar)]')} aria-hidden="true">
      <Icon className={className} />
    </span>
  );
};

export const WorkTypeLabel: React.FC<{ kind: string; className?: string }> = ({ kind, className }) => (
  <span className={cn('inline-flex min-w-0 items-center gap-1.5 text-[13px] text-fg-2', className)}>
    <WorkTypeIcon kind={kind} />
    <span className="truncate">{kind}</span>
  </span>
);

export const WorkStatusBadge: React.FC<{
  item: Pick<TaskItem, 'status' | 'issueType' | 'workType'>;
  customTypes?: CustomWorkType[];
  className?: string;
}> = ({ item, customTypes = [], className }) => (
  <span
    className={cn(
      STATUS_TONE_CLASS[item.status],
      'inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
      className,
    )}
  >
    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
    <span className="truncate">{stageLabel(item, customTypes)}</span>
  </span>
);

export const PriorityText: React.FC<{ priority: TaskItem['priority']; className?: string }> = ({
  priority,
  className,
}) => (
  <span className={cn('inline-flex items-center gap-1.5 text-[13px] text-fg-2', className)}>
    <PriorityIcon priority={priority} />
    {PRIORITY_TEXT[priority]}
  </span>
);

export const PersonChip: React.FC<{ user: UserProfile | null | undefined; className?: string }> = ({ user, className }) => {
  if (!user) return <UnassignedChip className={className} />;
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2 text-[13px]', className)}>
      <UserAvatar user={user} size="xs" />
      <span className="truncate">{user.name}</span>
    </span>
  );
};
