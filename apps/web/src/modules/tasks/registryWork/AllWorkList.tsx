import React from 'react';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { formatTaskDueDate, isTaskOverdue } from '../../../lib/taskDates';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { ptsText, STATUS_TONE_CLASS } from '../taskVisuals';
import { priorityColumn, WorkTable, type TableColumn, type TableItem } from '../workOutline';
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
}

function extraColumns(columns: ColumnPrefs, byId: ReadonlyMap<string, TaskItem>): TableColumn[] {
  const text = (key: string, label: string, width: number, read: (task: TaskItem) => string | undefined): TableColumn => ({
    key,
    label,
    width,
    render: (row) => read(byId.get(row.id)!) || '–',
  });
  return [
    ...(columns.priority ? [priorityColumn] : []),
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

/** One demo item as every flat work list draws it. */
export function workTableRow(task: TaskItem, { allItems, projects, teams, getUser, customTypes }: WorkRowContext): TableItem {
  const parent = parentOf(task, allItems);
  const user = getUser(task.assigneeId);
  const readiness = readinessOf(task, allItems);
  const done = task.completed || task.status === 'done';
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
    status: { label: stageLabel(task, customTypes), tone: STATUS_TONE_CLASS[task.status] },
    blockedReason: !done && readiness.startsWith('Blocked') ? readiness : undefined,
    priority: task.priority,
    person: task.assigneeId ? { name: user.name, avatar: <UserAvatar user={user} size="xs" /> } : undefined,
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
  ...context
}) => (
  <WorkTable
    label={caption}
    items={items.map((task) => workTableRow(task, context))}
    onOpen={onOpen}
    columns={extraColumns(columns, new Map(items.map((task) => [task.id, task])))}
    selectedIds={selectedIds}
    onToggleSelect={onToggleSelect}
  />
);
