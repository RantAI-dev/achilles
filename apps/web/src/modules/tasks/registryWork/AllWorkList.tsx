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

/** The title takes what the fixed columns leave, but never less than this. */
const TITLE_MIN = 200;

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
}) => {
  const minWidth =
    TITLE_MIN + 36 + 84 + 92 + 150 + 148 + 150 + 110 +
    (columns.start ? 100 : 0) +
    (columns.priority ? 92 : 0) +
    (columns.points ? 72 : 0) +
    (columns.labels ? 140 : 0) +
    (columns.source ? 130 : 0) +
    (columns.customFields ? 180 : 0);
  return (
    <div className="@container min-w-0 overflow-x-auto rounded-lg border border-border bg-card">
      <table
          aria-label={caption}
          // Fixed widths, so the columns of one group line up with those of the next.
          className="w-full min-w-(--list-min) table-fixed border-collapse text-left @max-[700px]:min-w-0 @[1230px]:min-w-(--list-min-wide)"
          style={{ '--list-min': `${minWidth}px`, '--list-min-wide': `${minWidth + 294}px` } as React.CSSProperties}
        >
        <thead className="border-b border-border bg-muted/30">
          <tr>
            <HeadCell className="w-9 pl-3 pr-0">
              <span className="sr-only">Select</span>
            </HeadCell>
            <HeadCell className="w-[84px]">Key</HeadCell>
            <HeadCell>Title</HeadCell>
            <HeadCell className="w-[92px] @max-[700px]:hidden">Type</HeadCell>
            <HeadCell className="w-[84px] hidden @[1230px]:table-cell">Parent</HeadCell>
            <HeadCell className="w-[150px] @max-[700px]:hidden">Project</HeadCell>
            <HeadCell className="w-[110px] hidden @[1230px]:table-cell">Team</HeadCell>
            <HeadCell className="w-[148px]">Status</HeadCell>
            <HeadCell className="w-[100px] hidden @[1230px]:table-cell">Readiness</HeadCell>
            <HeadCell className="w-[150px] @max-[700px]:hidden">Assignee</HeadCell>
            <HeadCell className="w-[110px]">Due</HeadCell>
            {columns.start && <HeadCell className="w-[100px] @max-[700px]:hidden">Start</HeadCell>}
            {columns.priority && <HeadCell className="w-[92px] @max-[700px]:hidden">Priority</HeadCell>}
            {columns.points && <HeadCell className="w-[72px] text-right @max-[700px]:hidden">Points</HeadCell>}
            {columns.labels && <HeadCell className="w-[140px] @max-[700px]:hidden">Labels</HeadCell>}
            {columns.source && <HeadCell className="w-[130px] @max-[700px]:hidden">Source</HeadCell>}
            {columns.customFields && <HeadCell className="w-[180px] @max-[700px]:hidden">Custom fields</HeadCell>}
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
                    className="align-middle"
                  />
                </td>
                <Cell className="whitespace-nowrap tabular-nums text-fg-3">
                  {task.key ?? '—'}
                  {parent && <span className="block max-w-24 truncate text-xs @[1230px]:hidden">↳ {parent.key ?? parent.title}</span>}
                </Cell>
                <Cell>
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
                <Cell className="@max-[700px]:hidden">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <WorkTypeIcon kind={kindOf(task)} />
                    <span className="truncate text-fg-2">{kindOf(task)}</span>
                  </span>
                </Cell>
                <Cell className="hidden truncate text-fg-3 @[1230px]:table-cell">
                  {parent ? <span className="truncate">{parent.key ?? parent.title}</span> : '—'}
                </Cell>
                <Cell className="@max-[700px]:hidden">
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
                <Cell className="hidden truncate text-fg-2 @[1230px]:table-cell">{teamNameOf(task.teamId, teams)}</Cell>
                <Cell>
                  <WorkStatusBadge item={task} customTypes={customTypes} />
                  {blocked !== 'Ready' && blocked !== 'Done' && (
                    <span className="mt-1 block text-xs text-fg-2 @[1230px]:hidden">{blocked}</span>
                  )}
                </Cell>
                <Cell className="hidden @[1230px]:table-cell">
                  <span className={cn('text-xs', blocked.startsWith('Blocked') ? 'cal-tone-red font-medium text-[var(--ce-text)]' : 'text-fg-3')}>
                    {blocked}
                  </span>
                </Cell>
                <Cell className="@max-[700px]:hidden">
                  <PersonChip user={user} />
                </Cell>
                <Cell className={cn('whitespace-nowrap tabular-nums', overdue ? 'cal-tone-red font-medium text-[var(--ce-text)]' : task.dueDate ? 'text-fg-2' : 'text-fg-3')}>
                  {task.dueDate ? formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status }) : '—'}
                </Cell>
                {columns.start && (
                  <Cell className="whitespace-nowrap tabular-nums text-fg-2 @max-[700px]:hidden">{task.startDate || '—'}</Cell>
                )}
                {columns.priority && (
                  <Cell className="@max-[700px]:hidden">
                    <PriorityText priority={task.priority} />
                  </Cell>
                )}
                {columns.points && (
                  <Cell className="whitespace-nowrap text-right tabular-nums text-fg-2 @max-[700px]:hidden">
                    {task.storyPoints === undefined ? '—' : ptsText(task.storyPoints)}
                  </Cell>
                )}
                {columns.labels && (
                  <Cell className="truncate text-fg-2 @max-[700px]:hidden">
                    {task.labels?.length ? task.labels.join(', ') : '—'}
                  </Cell>
                )}
                {columns.source && (
                  <Cell className="truncate text-fg-2 @max-[700px]:hidden">{task.sourceLabel || task.sourceType}</Cell>
                )}
                {columns.customFields && (
                  <Cell className="truncate text-fg-2 @max-[700px]:hidden">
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
};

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
                {due && <span className={cn('shrink-0', isTaskOverdue(task.dueDate, task.completed, task.status) && 'cal-tone-red font-medium text-[var(--ce-text)]')}>{due}</span>}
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
