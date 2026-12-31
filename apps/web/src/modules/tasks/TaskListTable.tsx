import React, { useState } from 'react';
import { GripVertical, User } from 'lucide-react';
import { CompleteCheck } from '../../components/ui/CompleteCheck';
import { DataTable, type DataColumn, type DataGroup } from '../../components/ui/data-table';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import { formatTaskDueDate, isTaskOverdue } from '../../lib/taskDates';
import type { TaskItem, TaskProject, UserProfile } from '../../types/achilles';
import { useElementWidth } from '../../lib/useElementWidth';
import {
  anchorForAction,
  describeReorderMove,
  RANK_DRAG_TYPE,
  type RankAnchor,
  type ReorderAction,
} from './manualOrder';
import { ReorderMenu } from './ReorderMenu';
import type { OutlineReorder } from './workOutline';
import { PriorityIcon, PriorityLabel, PRIORITY_RANK, PRIORITY_TEXT, ptsText, STATUS_ORDER, STATUS_TEXT, STATUS_TONE_CLASS, StatusIcon, TYPE_TEXT, TypeIcon } from './taskVisuals';
import { UnassignedAvatar, UnassignedChip } from './UnassignedMark';
import type { CustomWorkType } from './registryWork/types';
import { WorkStatusBadge } from './registryWork/Visuals';

export interface TaskListTableProps {
  tasks: TaskItem[];
  projects: TaskProject[];
  getUser: (id: string) => UserProfile;
  selectedId: string | null;
  onOpen: (id: string) => void;
  onToggle: (id: string) => void;
  /** Shown when there are no rows. */
  empty: React.ReactNode;
  /** Hide the project column inside a single project, where every row has the same one. */
  showProject?: boolean;
  /** Columns added after Points, such as the backlog's sprint. */
  extraColumns?: DataColumn<TaskItem>[];
  /** Column ids to leave out, for a list where another column already says the same thing. */
  omitColumns?: string[];
  /** Custom types name their own stages. */
  customTypes?: CustomWorkType[];
  /** For a table stacked under another with the same columns (backlog sections). */
  headerless?: boolean;
  ariaLabel?: string;
  /** Leave out the done checkbox, for lists of other people's work (reported by me). */
  showDone?: boolean;
  reorder?: OutlineReorder;
  /** Rows in folding sections under one header, such as My work by due date. */
  groups?: DataGroup<TaskItem>[];
}

/** Status as its icon alone, in the tone colour, with the word in a tooltip. */
const StatusDot: React.FC<{ status: TaskItem['status'] }> = ({ status }) => (
  <Tooltip content={STATUS_TEXT[status]}>
    <span aria-label={STATUS_TEXT[status]} className={cn(STATUS_TONE_CLASS[status], 'inline-flex text-[var(--ce-bar)]')}>
      <StatusIcon status={status} className="h-[15px] w-[15px]" />
    </span>
  </Tooltip>
);

/** The title opens the task; its full text shows in a tooltip only when the cell cuts it off. */
const TitleButton: React.FC<{ task: TaskItem; onOpen: (id: string) => void }> = ({ task, onOpen }) => {
  const [cut, setCut] = useState(false);
  return (
    <Tooltip content={task.title} disabled={!cut} side="bottom" align="start">
      <button
        type="button"
        onPointerEnter={(e) => setCut(e.currentTarget.scrollWidth > e.currentTarget.clientWidth)}
        onFocus={(e) => setCut(e.currentTarget.scrollWidth > e.currentTarget.clientWidth)}
        onClick={(e) => {
          e.stopPropagation();
          onOpen(task.id);
        }}
        className={cn(
          'block min-w-0 max-w-full truncate text-left text-sm outline-none cursor-pointer focus-visible:underline',
          task.completed ? 'text-fg-3 line-through decoration-border' : 'text-foreground'
        )}
      >
        {task.title}
      </button>
    </Tooltip>
  );
};

/** Tasks as one-line rows on the shared table: Key · Title · Project · Type · Status · Priority · Assignee · Due · Points. */
export const TaskListTable: React.FC<TaskListTableProps> = ({ tasks, projects, getUser, selectedId, onOpen, onToggle, empty, showProject = true, extraColumns = [], omitColumns = [], customTypes, headerless, ariaLabel = 'Tasks', showDone = true, reorder, groups }) => {
  const [box, width] = useElementWidth<HTMLDivElement>();
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; place: 'before' | 'after' } | null>(null);
  const [columnSorted, setColumnSorted] = useState(false);
  const effectiveReorder: OutlineReorder | undefined = reorder
    ? columnSorted
      ? { ...reorder, enabled: false, disabledReason: 'Clear column sort to reorder work.' }
      : reorder
    : undefined;
  const taskIds = tasks.map((row) => row.id);
  const runReorderAction = (task: TaskItem, action: ReorderAction) => {
    if (!effectiveReorder?.enabled) return;
    const anchor = anchorForAction(taskIds, task.id, action);
    if (!anchor) return;
    const index = taskIds.indexOf(task.id);
    const nextPos = action === 'up' ? index : action === 'down' ? index + 2 : action === 'top' ? 1 : taskIds.length;
    const labelText = task.key ?? task.title;
    effectiveReorder.onMove(task.id, labelText, anchor, describeReorderMove(labelText, action, nextPos, taskIds.length));
  };
  // Below 880 px (a side panel open, a small window) status, priority and assignee keep their icon
  // and move the words to a tooltip, so the title keeps room to be read.
  const tight = width > 0 && width < 880;
  // Below 640 px (a list beside a side peek) the title would get no room at all, so the columns
  // that repeat what the row's detail shows step aside.
  const narrow = width > 0 && width < 640;
  const projectOf = (t: TaskItem) => (t.projectId ? projects.find((p) => p.id === t.projectId) : undefined);

  const doneColumn: DataColumn<TaskItem> = {
      id: 'done',
      header: 'Done',
      hideHeader: true,
      width: 40,
      className: 'pl-2 pr-0',
      cell: (t) => <CompleteCheck checked={t.completed} label={t.title} onToggle={() => onToggle(t.id)} />,
    };

  const allColumns: DataColumn<TaskItem>[] = [
    ...(showDone ? [doneColumn] : []),
    {
      id: 'key',
      header: 'Key',
      width: 80,
      sortValue: (t) => t.key ?? '',
      className: 'text-[13px] tabular-nums text-fg-3',
      cell: (t) => t.key ?? '—',
    },
    {
      id: 'title',
      header: 'Title',
      sortValue: (t) => t.title.toLowerCase(),
      cell: (t) => <TitleButton task={t} onOpen={onOpen} />,
    },
    ...(showProject
      ? [
          {
            id: 'project',
            header: 'Project',
            width: 148,
            sortValue: (t: TaskItem) => projectOf(t)?.name ?? '~',
            cell: (t: TaskItem) => {
              const p = projectOf(t);
              if (!p) return <span className="text-[13px] text-fg-3">—</span>;
              return (
                <span className="flex min-w-0 items-center gap-2 text-[13px] text-fg-2">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: p.color }} />
                  <span className="truncate">{p.name}</span>
                </span>
              );
            },
          } satisfies DataColumn<TaskItem>,
        ]
      : []),
    {
      id: 'type',
      header: 'Type',
      width: tight ? 40 : 88,
      iconHeader: tight ? <TypeIcon type="story" className="h-[13px] w-[13px]" /> : undefined,
      sortValue: (t) => TYPE_TEXT[t.issueType ?? 'task'],
      cell: (t) => {
        const type = t.issueType ?? 'task';
        if (tight)
          return (
            <Tooltip content={TYPE_TEXT[type]}>
              <span className="inline-flex" aria-label={TYPE_TEXT[type]}>
                <TypeIcon type={type} />
              </span>
            </Tooltip>
          );
        return (
          <span className="flex min-w-0 items-center gap-2 text-[13px] text-fg-2">
            <TypeIcon type={type} />
            <span className="truncate">{TYPE_TEXT[type]}</span>
          </span>
        );
      },
    },
    {
      id: 'status',
      header: 'Status',
      width: tight ? 44 : 138,
      iconHeader: tight ? <StatusIcon status="in_progress" className="h-[13px] w-[13px]" /> : undefined,
      sortValue: (t) => STATUS_ORDER.indexOf(t.status),
      cell: (t) => (tight ? <StatusDot status={t.status} /> : <WorkStatusBadge item={t} customTypes={customTypes} />),
    },
    {
      id: 'priority',
      header: 'Priority',
      width: tight ? 40 : 96,
      iconHeader: tight ? <PriorityIcon priority="high" className="h-[13px] w-[13px]" /> : undefined,
      sortValue: (t) => PRIORITY_RANK[t.priority],
      cell: (t) =>
        tight ? (
          <Tooltip content={`${PRIORITY_TEXT[t.priority]} priority`}>
            <span className="inline-flex text-fg-2" aria-label={`${PRIORITY_TEXT[t.priority]} priority`}>
              <PriorityIcon priority={t.priority} />
            </span>
          </Tooltip>
        ) : (
          <PriorityLabel priority={t.priority} />
        ),
    },
    {
      id: 'assignee',
      header: 'Assignee',
      width: tight ? 44 : 152,
      iconHeader: tight ? <User className="h-3.5 w-3.5" /> : undefined,
      sortValue: (t) => (t.assigneeId ? getUser(t.assigneeId).name : 'Unassigned'),
      cell: (t) => {
        if (!t.assigneeId) {
          return tight ? (
            <Tooltip content="Unassigned">
              <span className="inline-flex">
                <UnassignedAvatar size="xs" />
              </span>
            </Tooltip>
          ) : (
            <UnassignedChip />
          );
        }
        const user = getUser(t.assigneeId);
        if (tight)
          return (
            <Tooltip content={user.name}>
              <span aria-label={user.name} className="inline-flex">
                <UserAvatar user={user} size="xs" />
              </span>
            </Tooltip>
          );
        return (
          <span className="flex min-w-0 items-center gap-2 text-[13px] text-fg-2">
            <UserAvatar user={user} size="xs" />
            <span className="truncate">{user.name}</span>
          </span>
        );
      },
    },
    {
      id: 'due',
      header: 'Due',
      width: 88,
      sortValue: (t) => t.dueDate,
      // Undated tasks stay last both ways; the same day falls back to priority, most urgent first.
      sortLast: (t) => !t.dueDate,
      sortThen: (t) => PRIORITY_RANK[t.priority],
      cell: (t) => {
        const late = isTaskOverdue(t.dueDate, t.completed, t.status);
        return (
          <span className={cn('text-[13px] tabular-nums', late ? 'cal-tone-red font-medium text-[var(--ce-text)]' : t.dueDate ? 'text-fg-2' : 'text-fg-3')}>
            {t.dueDate ? formatTaskDueDate(t.dueDate, { completed: t.completed, status: t.status }) : '—'}
          </span>
        );
      },
    },
    {
      id: 'points',
      header: 'Points',
      width: 64,
      align: 'right',
      sortValue: (t) => t.storyPoints ?? -1,
      cell: (t) => (
        <span className={cn('whitespace-nowrap text-[13px] tabular-nums', t.storyPoints === undefined ? 'text-fg-3' : 'text-fg-2')}>
          {t.storyPoints === undefined ? '—' : ptsText(t.storyPoints)}
        </span>
      ),
    },
    ...extraColumns,
    ...(effectiveReorder
      ? [
          {
            id: 'order',
            header: 'Order',
            hideHeader: true,
            width: 52,
            align: 'right' as const,
            cell: (t: TaskItem) => {
              const index = taskIds.indexOf(t.id);
              const labelText = t.key ?? t.title;
              const canDrag = effectiveReorder.enabled && tasks.length > 1;
              return (
                <span className="inline-flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                  {canDrag ? (
                    <button
                      type="button"
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData(RANK_DRAG_TYPE, t.id);
                        event.dataTransfer.effectAllowed = 'move';
                        setDragId(t.id);
                      }}
                      onDragEnd={() => {
                        setDragId(null);
                        setDropTarget(null);
                      }}
                      aria-label={`Drag to reorder ${labelText}`}
                      className="inline-flex h-6 w-4 shrink-0 cursor-grab items-center justify-center rounded text-fg-3 opacity-0 transition-opacity duration-150 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 pointer-coarse:hidden hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="w-4 shrink-0 pointer-coarse:hidden" aria-hidden="true" />
                  )}
                  <ReorderMenu
                    itemLabel={labelText}
                    canMoveUp={index > 0}
                    canMoveDown={index >= 0 && index < tasks.length - 1}
                    disabledReason={effectiveReorder.enabled ? null : effectiveReorder.disabledReason}
                    onAction={(action) => runReorderAction(t, action)}
                    revealOnRowHover
                    className="h-7 w-7 max-md:h-11 max-md:w-11"
                  />
                </span>
              );
            },
          },
        ]
      : []),
  ];
  const columns = allColumns.filter((c) => !omitColumns.includes(c.id) && !(narrow && ['key', 'project', 'type', 'points'].includes(c.id)));

  return (
    <div ref={box}>
      <DataTable
        onSortChange={setColumnSorted}
        rowProps={
          effectiveReorder
            ? (t) => {
                const overHere = dropTarget?.id === t.id;
                const index = taskIds.indexOf(t.id);
                return {
                  'data-work-id': t.id,
                  className: cn(
                    dragId === t.id && 'opacity-40',
                    overHere && dropTarget?.place === 'before' && 'border-t-2 border-t-primary',
                    overHere && dropTarget?.place === 'after' && 'border-b-2 border-b-primary',
                  ),
                  onDragOver: (event) => {
                    if (!effectiveReorder.enabled || !event.dataTransfer.types.includes(RANK_DRAG_TYPE)) return;
                    if (dragId === t.id) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    const rect = event.currentTarget.getBoundingClientRect();
                    const place = rect.height > 0 && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                    if (dropTarget?.id !== t.id || dropTarget.place !== place) setDropTarget({ id: t.id, place });
                  },
                  onDragLeave: (event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setDropTarget((current) => (current?.id === t.id ? null : current));
                    }
                  },
                  onDrop: (event) => {
                    if (!event.dataTransfer.types.includes(RANK_DRAG_TYPE)) return;
                    event.preventDefault();
                    const sourceId = event.dataTransfer.getData(RANK_DRAG_TYPE) || dragId;
                    const source = sourceId ? tasks.find((row) => row.id === sourceId) : undefined;
                    if (effectiveReorder.enabled && source && source.id !== t.id) {
                      const sourceIdx = taskIds.indexOf(source.id);
                      const place =
                        dropTarget?.id === t.id
                          ? dropTarget.place
                          : sourceIdx >= 0 && sourceIdx < index
                            ? 'after'
                            : 'before';
                      const anchor: RankAnchor = place === 'after' ? { afterId: t.id } : { beforeId: t.id };
                      const srcLabel = source.key ?? source.title;
                      effectiveReorder.onMove(source.id, srcLabel, anchor, describeReorderMove(srcLabel, 'drop'));
                    }
                    setDropTarget(null);
                    setDragId(null);
                  },
                } as React.HTMLAttributes<HTMLTableRowElement>;
              }
            : undefined
        }
        ariaLabel={ariaLabel}
        rows={tasks}
        columns={columns}
        rowKey={(t) => t.id}
        selectedKey={selectedId}
        onRowClick={(t) => onOpen(t.id)}
        empty={empty}
        headerless={headerless}
        groups={groups}
      />
    </div>
  );
};
