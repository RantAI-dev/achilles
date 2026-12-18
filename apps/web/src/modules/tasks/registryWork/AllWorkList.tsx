import { useIsPhone } from '../../../lib/phone';
import React from 'react';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import { formatTaskDueDate, isTaskOverdue } from '../../../lib/taskDates';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { ptsText } from '../taskVisuals';
import { PersonChip, PriorityText, WorkStatusBadge, WorkTypeIcon } from './Visuals';
import type { ColumnPrefs, CustomWorkType } from './types';
import { kindOf } from './workflow';
import { parentOf, projectOf, readinessOf, teamNameOf } from './workRules';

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

const HeadCell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <th scope="col" className={cn('whitespace-nowrap px-2.5 py-2 text-[11px] font-medium uppercase tracking-wide text-fg-3', className)}>
    {children}
  </th>
);

const Cell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <td className={cn('px-2.5 py-2.5 text-[13px] align-middle', className)}>{children}</td>
);

const DesktopWorkList: React.FC<AllWorkListProps> = ({
  items,
  allItems,
  projects,
  teams,
  getUser,
  columns,
  customTypes,
  selectedIds,
  onToggleSelect,
  onOpen,
  caption = 'Work items',
}) => (
  <div className="@container min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
    <table aria-label={caption} className="w-full min-w-[940px] border-collapse text-left">
      <thead className="border-b border-border bg-muted/30">
        <tr>
          <HeadCell className="w-9 pl-3 pr-0">
            <span className="sr-only">Select</span>
          </HeadCell>
          <HeadCell>Key</HeadCell>
          <HeadCell>Title</HeadCell>
          <HeadCell>Type</HeadCell>
          <HeadCell className="hidden @[1230px]:table-cell">Parent</HeadCell>
          <HeadCell>Project</HeadCell>
          <HeadCell className="hidden @[1230px]:table-cell">Team</HeadCell>
          <HeadCell>Status</HeadCell>
          <HeadCell className="hidden @[1230px]:table-cell">Readiness</HeadCell>
          <HeadCell>Assignee</HeadCell>
          <HeadCell>Due</HeadCell>
          {columns.start && <HeadCell>Start</HeadCell>}
          {columns.priority && <HeadCell>Priority</HeadCell>}
          {columns.points && <HeadCell className="text-right">Points</HeadCell>}
          {columns.labels && <HeadCell>Labels</HeadCell>}
          {columns.source && <HeadCell>Source</HeadCell>}
          {columns.customFields && <HeadCell>Custom fields</HeadCell>}
        </tr>
      </thead>
      <tbody>
        {items.map((task) => {
          const project = projectOf(task, projects);
          const parent = parentOf(task, allItems);
          const blocked = readinessOf(task, allItems);
          const overdue = isTaskOverdue(task.dueDate, task.completed, task.status);
          const user = getUser(task.assigneeId);
          const customEntries = Object.entries(task.customFields ?? {});
          return (
            <tr
              key={task.id}
              onClick={() => onOpen(task.id)}
              className="cursor-pointer border-b border-border/70 transition-colors duration-150 last:border-b-0 hover:bg-hover"
            >
              <td className="w-9 py-2 pl-3 pr-0 align-middle" onClick={(event) => event.stopPropagation()}>
                <Checkbox
                  checked={selectedIds.has(task.id)}
                  onCheckedChange={(checked) => onToggleSelect(task.id, checked)}
                  aria-label={`Select ${task.key ?? task.title}`}
                />
              </td>
              <Cell className="whitespace-nowrap tabular-nums text-fg-3">
                {task.key ?? '—'}
                {parent && <span className="block max-w-24 truncate text-xs @[1230px]:hidden">↳ {parent.key ?? parent.title}</span>}
              </Cell>
              <Cell className="max-w-[260px]">
                <button
                  type="button"
                  title={task.title}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpen(task.id);
                  }}
                  className={cn(
                    'block min-h-6 max-w-full truncate rounded-sm text-left text-[13px] font-medium outline-none cursor-pointer hover:underline focus-visible:ring-2 focus-visible:ring-ring/40',
                    task.completed || task.status === 'done' ? 'text-fg-3 line-through decoration-border' : 'text-foreground',
                  )}
                >
                  {task.title}
                </button>
              </Cell>
              <Cell>
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <WorkTypeIcon kind={kindOf(task)} />
                  <span className="truncate text-fg-2">{kindOf(task)}</span>
                </span>
              </Cell>
              <Cell className="hidden max-w-[150px] whitespace-nowrap text-fg-3 @[1230px]:table-cell">
                {parent ? <span className="truncate">{parent.key ?? parent.title}</span> : '—'}
              </Cell>
              <Cell className="max-w-[150px]">
                {project ? (
                  <span className="flex min-w-0 items-center gap-1.5 text-fg-2">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
                    <span className="truncate">{project.name}</span>
                  </span>
                ) : (
                  <span className="text-fg-3">No project</span>
                )}
                {task.teamId && <span className="block truncate text-xs text-fg-3 @[1230px]:hidden">{teamNameOf(task.teamId, teams)}</span>}
              </Cell>
              <Cell className="hidden max-w-[140px] truncate text-fg-2 @[1230px]:table-cell">{teamNameOf(task.teamId, teams)}</Cell>
              <Cell>
                <WorkStatusBadge item={task} customTypes={customTypes} />
                {blocked !== 'Ready' && blocked !== 'Done' && (
                  <span className="mt-1 block text-xs text-fg-2 @[1230px]:hidden">{blocked}</span>
                )}
              </Cell>
              <Cell className="hidden whitespace-nowrap @[1230px]:table-cell">
                <span className={cn('text-xs', blocked.startsWith('Blocked') ? 'cal-tone-red font-medium text-[var(--ce-text)]' : 'text-fg-3')}>
                  {blocked}
                </span>
              </Cell>
              <Cell className="max-w-[160px]">
                <PersonChip user={user} />
              </Cell>
              <Cell className={cn('whitespace-nowrap tabular-nums', overdue ? 'cal-tone-red font-medium text-[var(--ce-text)]' : task.dueDate ? 'text-fg-2' : 'text-fg-3')}>
                {task.dueDate ? formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status }) : '—'}
              </Cell>
              {columns.start && (
                <Cell className="whitespace-nowrap tabular-nums text-fg-2">{task.startDate || '—'}</Cell>
              )}
              {columns.priority && (
                <Cell>
                  <PriorityText priority={task.priority} />
                </Cell>
              )}
              {columns.points && (
                <Cell className="whitespace-nowrap text-right tabular-nums text-fg-2">
                  {task.storyPoints === undefined ? '—' : ptsText(task.storyPoints)}
                </Cell>
              )}
              {columns.labels && (
                <Cell className="max-w-[180px] truncate text-fg-2">
                  {task.labels?.length ? task.labels.join(', ') : '—'}
                </Cell>
              )}
              {columns.source && (
                <Cell className="max-w-[150px] truncate text-fg-2">{task.sourceLabel || task.sourceType}</Cell>
              )}
              {columns.customFields && (
                <Cell className="max-w-[200px] truncate text-fg-2">
                  {customEntries.length ? customEntries.map(([key, value]) => `${key}: ${value}`).join(' · ') : '—'}
                </Cell>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

export function AllWorkList(props: AllWorkListProps) {
  const phone = useIsPhone();
  if (!phone) return <DesktopWorkList {...props} />;
  const { items, projects, allItems, selectedIds, onToggleSelect, onOpen, customTypes } = props;
  return (
    <ul aria-label={props.caption ?? 'Work items'} className="divide-y divide-border border-y border-border">
      {items.map(task => {
        const project = projectOf(task, projects);
        const readiness = readinessOf(task, allItems);
        const done = task.completed || task.status === 'done';
        const due = task.dueDate && formatTaskDueDate(task.dueDate, task);
        return (
          <li key={task.id} className="flex min-w-0 items-start gap-2 py-1">
            <Checkbox
              className="mt-3"
              checked={selectedIds.has(task.id)}
              onCheckedChange={checked => onToggleSelect(task.id, checked)}
              aria-label={`Select ${task.key ?? task.title}`}
            />
            <button type="button" aria-label={task.title} onClick={() => onOpen(task.id)}
              className="flex min-w-0 flex-1 flex-col gap-1.5 rounded py-2 text-left focus-visible:ring-2 focus-visible:ring-ring">
              <span className={cn('text-sm font-medium [overflow-wrap:anywhere]', done && 'text-fg-3 line-through')}>
                {task.title}
              </span>
              <span className="flex max-w-full items-center gap-2 text-xs text-fg-3">
                <span className="shrink-0">{task.key}</span>
                <span className="truncate">{project?.name ?? 'No project'}</span>
                {due && <span className={cn('shrink-0', isTaskOverdue(task.dueDate, task.completed, task.status) && 'text-destructive')}>{due}</span>}
              </span>
              <span className="flex flex-wrap items-center gap-2 text-xs text-fg-2">
                <WorkStatusBadge item={task} customTypes={customTypes} />
                {readiness !== 'Ready' && readiness !== 'Done' && readiness}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
