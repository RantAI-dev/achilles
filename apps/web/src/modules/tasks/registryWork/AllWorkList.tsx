import React from 'react';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { formatTaskDueDate, isTaskOverdue } from '../../../lib/taskDates';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { ptsText, STATUS_TONE_CLASS } from '../taskVisuals';
import { buildOutline, WorkOutline, type OutlineColumn, type OutlineFold, type OutlineItem, type OutlineReorder } from '../workOutline';
import { teamVisual } from '../workTeams/teamVisual';
import type { ColumnPrefs, CustomWorkType } from './types';
import { kindOf, stageLabel } from './workflow';
import { parentOf, progressOf, projectOf, readinessOf, teamNameOf } from './workRules';

export interface AllWorkListProps {
  items: TaskItem[];
  allItems: TaskItem[];
  projects: TaskProject[];
  teams: Team[];
  getUser: (id: string) => UserProfile;
  columns: ColumnPrefs;
  customTypes: CustomWorkType[];
  selectedIds: Set<string>;
  onToggleSelect: (id: string, checked: boolean) => void;
  onOpen: (id: string) => void;
  caption?: string;
  fold: OutlineFold;
  /** A filter is on: branches stay open so every match shows. */
  filtered: boolean;
  /** Where a match may find the parent it belongs to. Inside a group that is the group itself. */
  pool: TaskItem[];
  /** The group heading already names it, so every row would repeat the same value. */
  hideProject?: boolean;
  hideTeam?: boolean;
  canAddChild?: (task: TaskItem) => boolean;
  onAddChild?: (task: TaskItem) => void;
  reorder?: OutlineReorder;
}

function extraColumns(columns: ColumnPrefs, byId: ReadonlyMap<string, TaskItem>): OutlineColumn[] {
  const text = (key: string, label: string, width: number, read: (task: TaskItem) => string | undefined): OutlineColumn => ({
    key,
    label,
    width,
    render: (row) => read(byId.get(row.id)!) || '–',
  });
  return [
    ...(columns.start ? [text('start', 'Start', 100, (task) => task.startDate)] : []),
    ...(columns.points ? [text('points', 'Points', 72, (task) => (task.storyPoints === undefined ? '' : ptsText(task.storyPoints)))] : []),
    ...(columns.labels ? [text('labels', 'Labels', 140, (task) => task.labels?.join(', '))] : []),
    ...(columns.source ? [text('source', 'Source', 130, (task) => task.sourceLabel || task.sourceType)] : []),
    ...(columns.customFields
      ? [text('customFields', 'Custom fields', 180, (task) => Object.entries(task.customFields ?? {}).map(([key, value]) => `${key}: ${value}`).join(' · '))]
      : []),
  ];
}

export interface WorkRowContext {
  allItems: TaskItem[];
  projects: TaskProject[];
  teams: Team[];
  getUser: (id: string) => UserProfile;
  customTypes: CustomWorkType[];
}

/** One demo item as every work list draws it. */
export function workTableRow(task: TaskItem, { allItems, projects, teams, getUser, customTypes }: WorkRowContext): OutlineItem {
  const parent = parentOf(task, allItems);
  const user = task.assigneeId ? getUser(task.assigneeId) : null;
  const readiness = readinessOf(task, allItems);
  const done = task.completed || task.status === 'done';
  const team = teams.find((row) => row.id === task.teamId);
  return {
    id: task.id,
    parentId: parent?.id,
    isEpic: task.issueType === 'epic',
    done,
    key: task.key ?? '—',
    title: task.title,
    kind: kindOf(task),
    parentLabel: parent && (parent.key ?? parent.title),
    project: projectOf(task, projects),
    team: task.teamId ? teamNameOf(task.teamId, teams) : undefined,
    teamTone: team && teamVisual(team.name, team).tone,
    status: { label: stageLabel(task, customTypes), tone: STATUS_TONE_CLASS[task.status] },
    blockedReason: !done && readiness.startsWith('Blocked') ? readiness : undefined,
    priority: task.priority,
    person: user ? { name: user.name, avatar: <UserAvatar user={user} size="xs" /> } : undefined,
    due: task.dueDate ? formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status }) : undefined,
    late: isTaskOverdue(task.dueDate, task.completed, task.status),
    progress: progressOf(task, allItems),
  };
}

export const AllWorkList: React.FC<AllWorkListProps> = ({
  items,
  columns,
  selectedIds,
  onToggleSelect,
  onOpen,
  caption = 'Work items',
  fold,
  filtered,
  pool,
  hideProject = false,
  hideTeam = false,
  canAddChild,
  onAddChild,
  reorder,
  ...context
}) => {
  const byId = new Map([...pool, ...items].map((task) => [task.id, task]));
  const toRow = (task: TaskItem): OutlineItem => {
    const row = workTableRow(task, context);
    // Under an unseen parent the depth is unknown, so the row cannot say whether a child still fits.
    const depthKnown = !row.parentId || byId.has(row.parentId);
    return { ...row, canAddChild: depthKnown && !!canAddChild?.(task) };
  };
  return (
    <WorkOutline
      label={caption}
      nodes={buildOutline(items.map(toRow), pool.map(toRow))}
      fold={filtered ? { ...fold, isFolded: () => false } : fold}
      onOpen={onOpen}
      onAddChild={onAddChild && ((row) => onAddChild(byId.get(row.id)!))}
      showProject={!hideProject}
      hideTeam={hideTeam}
      hidePriority={!columns.priority}
      columns={extraColumns(columns, byId)}
      selectedIds={selectedIds}
      onToggleSelect={onToggleSelect}
      reorder={reorder}
    />
  );
};
