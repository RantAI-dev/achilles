import React, { useRef, useState } from 'react';
import { ChevronDown, ChevronRight, GripVertical, Lock, Plus } from 'lucide-react';
import { cn } from '../../../lib/cn';
import type { TaskPriority } from '../../../types/achilles';
import {
  anchorForAction,
  describeReorderMove,
  RANK_DRAG_TYPE,
  type RankAnchor,
  type ReorderAction,
} from '../manualOrder';
import { ReorderMenu } from '../ReorderMenu';
import { PRIORITY_TEXT, PriorityIcon } from '../taskVisuals';
import { UnassignedAvatar } from '../UnassignedMark';
import { teamVisual } from '../workTeams/teamVisual';
import { TypeCheck } from './TypeCheck';
import { MAX_LEVEL, type OutlineNode, type OutlineRow, type OutlineSource, outlineRows } from './tree';
import type { OutlineFold } from './useOutlineFold';

export interface OutlineItem extends OutlineSource {
  /** Shown in the first column; an item without one still opens by its title. */
  key: string;
  title: string;
  /** Type name as people read it: "Epic", "Content", "Approval". */
  kind: string;
  team?: string;
  /** The colour of the team's icon; read from its name when absent. */
  teamTone?: string;
  project?: { name: string; color?: string };
  status: { label: string; tone: string };
  /** Why the work cannot move. The pill then says "Blocked" and keeps the status in its tooltip. */
  blockedReason?: string;
  priority?: TaskPriority;
  person?: { name: string; avatar: React.ReactNode };
  due?: string;
  late?: boolean;
  points?: number;
  progress?: { done: number; total: number };
  /** Named when the parent is not part of the loaded rows. */
  parentLabel?: string;
  canAddChild?: boolean;
}

export interface OutlineColumn {
  key: string;
  label: string;
  width: number;
  render: (item: OutlineItem) => React.ReactNode;
}

export interface OutlineReorder {
  enabled: boolean;
  disabledReason?: string | null;
  onMove: (itemId: string, itemLabel: string, anchor: RankAnchor, announcement: string) => void;
}

export interface WorkOutlineProps {
  label: string;
  nodes: readonly OutlineNode<OutlineItem>[];
  fold: OutlineFold;
  onOpen: (id: string) => void;
  onAddChild?: (item: OutlineItem) => void;
  /** Row actions beyond opening the item, drawn as one menu button. */
  renderMenu?: (item: OutlineItem) => React.ReactNode;
  reorder?: OutlineReorder;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  /** For lists that span projects. The team then waits for 1180px, so titles keep their room. */
  showProject?: boolean;
  hideTeam?: boolean;
  hidePriority?: boolean;
  /** Columns the person switched on, shown from 780px of list width. */
  columns?: readonly OutlineColumn[];
}

const STATUS = 118;
/** Fits a date with its year: "Jan 16, 2027". */
const DUE = 82;
const PROJECT = 140;
const TEAM = 124;
/** The title takes what the other columns leave, but never less than this. */
const TITLE_MIN = 320;
const GAP = 'gap-x-2';
const GAP_PX = 8;

interface Layout {
  menu: boolean;
  add: boolean;
  points: boolean;
  project: boolean;
  team: boolean;
  priority: boolean;
  columns: readonly OutlineColumn[];
}

function template({ menu, add, points, project, team, priority, columns }: Layout) {
  const actionsWidth = (menu ? 28 : 0) + (add ? 28 : 0) || 8;
  const actions = `${actionsWidth}px`;
  const extra = columns.map((column) => column.width);
  const wide = (widths: (number | false)[]) => {
    const fixed = widths.filter((width) => width !== false);
    const min = TITLE_MIN + fixed.reduce((sum, width) => sum + width + GAP_PX, GAP_PX);
    return { columns: `minmax(0,1fr) ${fixed.map((width) => `${width}px`).join(' ')}`, min: `${min}px` };
  };
  const lg = wide([project && PROJECT, !project && team && TEAM, STATUS, ...extra, 60, DUE, actionsWidth]);
  const full = (withTeam: boolean) =>
    wide([project && PROJECT, withTeam && TEAM, STATUS, priority && 84, ...extra, 60, DUE, points && 32, actionsWidth]);
  const xl = full(team && !project);
  const xxl = full(team);
  return {
    '--outline-xs': `auto minmax(0,1fr) ${menu ? 36 : 24}px`,
    '--outline-sm': `minmax(0,1fr) ${STATUS}px 28px ${DUE}px ${menu ? 28 : 8}px`,
    '--outline-md': `minmax(0,1fr) ${STATUS}px 60px ${DUE}px ${actions}`,
    '--outline-lg': lg.columns,
    '--outline-lg-min': lg.min,
    '--outline-xl': xl.columns,
    '--outline-xl-min': xl.min,
    '--outline-2xl': xxl.columns,
    '--outline-2xl-min': xxl.min,
  } as React.CSSProperties;
}

const gridClass = cn(
  'grid items-center grid-cols-(--outline-xs) @[480px]:grid-cols-(--outline-sm) @[640px]:grid-cols-(--outline-md)',
  '@[780px]:grid-cols-(--outline-lg) @[1000px]:grid-cols-(--outline-xl) @[1180px]:grid-cols-(--outline-2xl)',
  GAP,
);
const FROM_SM = '@max-[480px]:hidden';
const FROM_MD = '@max-[640px]:hidden';
const FROM_LG = '@max-[780px]:hidden';
const FROM_XL = '@max-[1000px]:hidden';
const FROM_2XL = '@max-[1180px]:hidden';
const iconButton =
  'grid h-6 w-6 shrink-0 place-items-center rounded-md text-fg-3 transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer';

export const OutlineStatus: React.FC<{ item: Pick<OutlineItem, 'status' | 'blockedReason'> }> = ({ item }) => {
  const blocked = item.blockedReason;
  return (
    <span
      title={blocked ? `${item.status.label} · ${blocked}` : undefined}
      className={cn(
        blocked ? 'cal-tone-orange' : item.status.tone,
        'inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full bg-[var(--ce-bg)] px-2 text-xs font-medium text-[var(--ce-text)]',
      )}
    >
      {blocked ? (
        <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
      ) : (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />
      )}
      <span className="truncate">{blocked ? 'Blocked' : item.status.label}</span>
      {blocked && <span className="sr-only">{`. ${item.status.label}. ${blocked}`}</span>}
    </span>
  );
};

export const TeamCell: React.FC<{ name?: string; tone?: string }> = ({ name, tone }) =>
  name ? (
    <span className={cn(tone ?? teamVisual(name).tone, 'flex min-w-0 items-center gap-2')}>
      <span className="h-2 w-2 shrink-0 rounded-[3px] bg-[var(--ce-bar)]" aria-hidden="true" />
      <span className="truncate text-fg-2" title={name}>{name}</span>
    </span>
  ) : (
    <span className="text-fg-3">No team</span>
  );

export const ProjectCell: React.FC<{ project: OutlineItem['project'] }> = ({ project }) =>
  project ? (
    <span className="flex min-w-0 items-center gap-2">
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color ?? 'var(--fg-3)' }} aria-hidden="true" />
      <span className="truncate text-fg-2" title={project.name}>{project.name}</span>
    </span>
  ) : (
    <span className="text-fg-3">No project</span>
  );

const Progress: React.FC<{ item: OutlineItem }> = ({ item }) => {
  const { progress } = item;
  if (!progress?.total) return null;
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-fg-2">
      {item.isEpic && (
        <span className="h-1 w-12 overflow-hidden rounded-full bg-border @max-[900px]:hidden" aria-hidden="true">
          <span className="block h-full rounded-full bg-ok" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
        </span>
      )}
      <span aria-hidden="true">{`${progress.done}/${progress.total}`}</span>
      <span className="sr-only">{`${progress.done} of ${progress.total} done`}</span>
    </span>
  );
};

/** Lines from a row back to its parent, unbroken from the first child to the last. */
const Branches: React.FC<{ row: OutlineRow<OutlineItem> }> = ({ row }) => {
  if (!row.level) return null;
  const line = 'absolute border-fg-3/35';
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-0">
      {row.guides.slice(1).map((goesOn, index) =>
        goesOn ? <span key={index} className={cn(line, '-top-px bottom-0 border-l')} style={{ left: 16 + index * 22 }} /> : null)}
      {row.position < row.siblings && <span className={cn(line, '-top-px bottom-0 border-l')} style={{ left: 16 + (row.level - 1) * 22 }} />}
      <span className={cn(line, '-top-px h-[23px] w-2.5 rounded-bl-md border-b border-l')} style={{ left: 16 + (row.level - 1) * 22 }} />
    </span>
  );
};

/**
 * Work as a tree of epics, items and their children. Arrow keys move between rows; Right and Left
 * open and close the one in focus, as in a file tree.
 */
export const WorkOutline: React.FC<WorkOutlineProps> = ({
  label,
  nodes,
  fold,
  onOpen,
  onAddChild,
  renderMenu,
  reorder,
  selectedIds,
  onToggleSelect,
  showProject = false,
  hideTeam = false,
  hidePriority = false,
  columns = [],
}) => {
  const root = useRef<HTMLDivElement>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; place: 'before' | 'after' } | null>(null);
  const rows = outlineRows(nodes, fold.isFolded);
  const points = rows.some((row) => row.item.points !== undefined);
  const selecting = !!selectedIds?.size;
  const hasMenu = Boolean(renderMenu || reorder);
  const teamFrom = showProject ? FROM_2XL : FROM_LG;
  const layout = template({
    menu: hasMenu,
    add: !!onAddChild,
    points,
    project: showProject,
    team: !hideTeam,
    priority: !hidePriority,
    columns,
  });

  const siblingGroupKey = (item: OutlineItem) =>
    item.parentId ? `p:${item.parentId}` : item.isEpic ? 'root:epic' : 'root:item';

  const siblingsByGroup = new Map<string, string[]>();
  for (const row of rows) {
    if (row.context) continue;
    const key = siblingGroupKey(row.item);
    const list = siblingsByGroup.get(key);
    if (list) list.push(row.item.id);
    else siblingsByGroup.set(key, [row.item.id]);
  }
  const draggedRow = dragId ? rows.find((row) => row.item.id === dragId) : undefined;
  const canDropOn = (target: OutlineRow<OutlineItem>) =>
    Boolean(
      reorder?.enabled &&
        draggedRow &&
        !target.context &&
        draggedRow.item.id !== target.item.id &&
        siblingGroupKey(draggedRow.item) === siblingGroupKey(target.item),
    );

  const runMenuAction = (row: OutlineRow<OutlineItem>, action: ReorderAction) => {
    if (!reorder?.enabled) return;
    const siblings = siblingsByGroup.get(siblingGroupKey(row.item)) ?? [];
    const anchor = anchorForAction(siblings, row.item.id, action);
    if (!anchor) return;
    const index = siblings.indexOf(row.item.id);
    const nextPos =
      action === 'up' ? index : action === 'down' ? index + 2 : action === 'top' ? 1 : siblings.length;
    const labelText = row.item.key || row.item.title;
    reorder.onMove(
      row.item.id,
      labelText,
      anchor,
      describeReorderMove(labelText, action, nextPos, siblings.length),
    );
  };

  const move = (event: React.KeyboardEvent<HTMLElement>, row: OutlineRow<OutlineItem>, index: number) => {
    const target = event.target as HTMLElement;
    if (!target.matches('[data-outline-open],[data-outline-fold]') || event.altKey || event.ctrlKey || event.metaKey) return;
    const focusRow = (next: number) =>
      root.current?.querySelectorAll<HTMLElement>('[data-outline-open]')[next]?.focus();
    if (event.key === 'ArrowDown') focusRow(Math.min(rows.length - 1, index + 1));
    else if (event.key === 'ArrowUp') focusRow(Math.max(0, index - 1));
    else if (event.key === 'ArrowRight' && row.hasChildren && !row.expanded) fold.setFolded(row.item.id, false);
    else if (event.key === 'ArrowLeft' && row.expanded) fold.setFolded(row.item.id, true);
    else if (event.key === 'ArrowLeft' && row.level > 0) {
      let parent = index - 1;
      while (parent > 0 && rows[parent]!.level >= row.level) parent -= 1;
      focusRow(parent);
    } else return;
    event.preventDefault();
  };

  return (
    <div className={cn('@container min-w-0', columns.length > 0 && 'overflow-x-auto')}>
      <div
        ref={root}
        role="treegrid"
        aria-label={label}
        style={layout}
        // Only columns the person added can outgrow the list, and then it scrolls sideways.
        className={cn(columns.length > 0 && '@[780px]:min-w-(--outline-lg-min) @[1000px]:min-w-(--outline-xl-min) @[1180px]:min-w-(--outline-2xl-min)')}
      >
        <div role="row" className={cn(gridClass, '@max-[480px]:sr-only min-h-9 border-b border-border px-1 text-xs text-fg-3')}>
          <span role="columnheader" className="pl-1.5">Work item</span>
          {showProject && <span role="columnheader" className={FROM_LG}>Project</span>}
          {!hideTeam && <span role="columnheader" className={teamFrom}>Team</span>}
          <span role="columnheader">Status</span>
          {!hidePriority && <span role="columnheader" className={FROM_XL}>Priority</span>}
          {columns.map((column) => (
            <span key={column.key} role="columnheader" className={cn('truncate', FROM_LG)}>{column.label}</span>
          ))}
          <span role="columnheader" className={cn(hasMenu && FROM_SM)}>
            <span className="@max-[640px]:sr-only">Assignee</span>
          </span>
          <span role="columnheader" className={FROM_SM}>Due</span>
          {points && <span role="columnheader" className={cn('text-right', FROM_XL)}>Pts</span>}
          <span role="columnheader" className={cn(!hasMenu && FROM_SM)}><span className="sr-only">Actions</span></span>
        </div>
        {rows.map((row, index) => {
          const { item } = row;
          const selected = selectedIds?.has(item.id) ?? false;
          // A parent shown only for context is not part of the result, so it cannot be picked.
          const onToggle = row.context ? undefined : onToggleSelect;
          const siblings = row.context ? [] : (siblingsByGroup.get(siblingGroupKey(item)) ?? []);
          const siblingIndex = siblings.indexOf(item.id);
          const draggableRow = Boolean(reorder?.enabled && !row.context && siblings.length > 1);
          const overHere = dropTarget?.id === item.id;
          return (
            <div
              key={item.id}
              role="row"
              data-work-id={item.id}
              // On phones the status sits under the title, so it starts where the title does.
              style={{ '--outline-indent': `${54 + row.level * 22}px` } as React.CSSProperties}
              aria-level={row.level + 1}
              aria-posinset={row.position}
              aria-setsize={row.siblings}
              aria-expanded={row.hasChildren ? row.expanded : undefined}
              aria-selected={onToggle ? selected : undefined}
              onKeyDown={(event) => move(event, row, index)}
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes(RANK_DRAG_TYPE)) return;
                if (!canDropOn(row)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                const place = rect.height > 0 && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                if (dropTarget?.id !== item.id || dropTarget.place !== place) {
                  setDropTarget({ id: item.id, place });
                }
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setDropTarget((current) => (current?.id === item.id ? null : current));
                }
              }}
              onDrop={(event) => {
                if (!event.dataTransfer.types.includes(RANK_DRAG_TYPE)) return;
                event.preventDefault();
                const sourceId = event.dataTransfer.getData(RANK_DRAG_TYPE) || dragId;
                const sourceRow = sourceId ? rows.find((r) => r.item.id === sourceId) : undefined;
                if (
                  reorder?.enabled &&
                  sourceRow &&
                  !row.context &&
                  sourceRow.item.id !== item.id &&
                  siblingGroupKey(sourceRow.item) === siblingGroupKey(item)
                ) {
                  const sourceIdx = siblings.indexOf(sourceRow.item.id);
                  const place =
                    dropTarget?.id === item.id
                      ? dropTarget.place
                      : sourceIdx >= 0 && sourceIdx < siblingIndex
                        ? 'after'
                        : 'before';
                  const anchor: RankAnchor = place === 'after' ? { afterId: item.id } : { beforeId: item.id };
                  const labelText = sourceRow.item.key || sourceRow.item.title;
                  reorder.onMove(sourceRow.item.id, labelText, anchor, describeReorderMove(labelText, 'drop'));
                }
                setDropTarget(null);
                setDragId(null);
              }}
              className={cn(
                gridClass,
                'group/row relative min-h-11 border-b border-border px-1 text-[13px] transition-colors duration-150 hover:bg-hover @max-[480px]:py-1.5',
                item.isEpic && 'bg-muted/45',
                selected && 'bg-primary/5',
                dragId === item.id && 'opacity-40',
                overHere && dropTarget?.place === 'before' && 'border-t-2 border-t-primary',
                overHere && dropTarget?.place === 'after' && 'border-b-2 border-b-primary',
              )}
            >
              <Branches row={row} />
              <div
                role="gridcell"
                className={cn(
                  'relative flex min-w-0 items-center gap-2 self-stretch @max-[640px]:gap-1.5 @max-[480px]:col-span-2',
                  row.level === 1 && 'pl-[22px]',
                  row.level >= 2 && 'pl-11',
                )}
              >
                {reorder &&
                  (draggableRow ? (
                    <button
                      type="button"
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData(RANK_DRAG_TYPE, item.id);
                        event.dataTransfer.effectAllowed = 'move';
                        setDragId(item.id);
                      }}
                      onDragEnd={() => {
                        setDragId(null);
                        setDropTarget(null);
                      }}
                      aria-label={`Drag to reorder ${item.key || item.title}`}
                      className="inline-flex h-6 w-4 shrink-0 cursor-grab items-center justify-center rounded text-fg-3 opacity-0 transition-opacity duration-150 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 pointer-coarse:hidden hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="w-4 shrink-0 pointer-coarse:hidden" aria-hidden="true" />
                  ))}
                {row.hasChildren ? (
                  <button
                    type="button"
                    data-outline-fold
                    onClick={() => fold.setFolded(item.id, row.expanded)}
                    aria-label={`${row.expanded ? 'Collapse' : 'Expand'} ${item.title}`}
                    className={cn(iconButton, 'relative max-md:h-11')}
                  >
                    {row.expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  </button>
                ) : (
                  <span className="w-6 shrink-0" aria-hidden="true" />
                )}
                <TypeCheck
                  kind={item.kind}
                  itemKey={item.key}
                  selected={selected}
                  selecting={selecting}
                  onToggle={onToggle && ((checked) => onToggle(item.id, checked))}
                />
                <span className="flex min-w-0 flex-1 items-center gap-2.5 @max-[640px]:flex-col @max-[640px]:items-start @max-[640px]:gap-0 @max-[640px]:py-1.5 @max-[480px]:py-0.5">
                  <span className="shrink-0 text-xs tabular-nums text-fg-3 @min-[640px]:min-w-[54px]">
                    <span className="sr-only">{`${item.kind} `}</span>
                    {item.key}
                    {row.level === 0 && item.parentLabel && <span className="ml-1.5">{`in ${item.parentLabel}`}</span>}
                  </span>
                  <span className="flex min-w-0 max-w-full items-center gap-2.5">
                    <button
                      type="button"
                      data-outline-open
                      onClick={() => onOpen(item.id)}
                      title={item.title}
                      className={cn(
                        'min-w-0 truncate rounded-sm py-1 text-left hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer @max-[480px]:line-clamp-2 @max-[480px]:whitespace-normal @max-[480px]:py-0 @max-[480px]:leading-snug',
                        item.isEpic ? 'font-semibold' : 'font-normal',
                        row.context ? 'text-fg-3' : 'text-foreground',
                      )}
                    >
                      {item.title}
                    </button>
                    <Progress item={item} />
                  </span>
                </span>
              </div>
              {showProject && <div role="gridcell" className={cn('min-w-0', FROM_LG)}><ProjectCell project={item.project} /></div>}
              {!hideTeam && <div role="gridcell" className={cn('min-w-0', teamFrom)}><TeamCell name={item.team} tone={item.teamTone} /></div>}
              <div
                role="gridcell"
                className="flex min-w-0 @max-[480px]:col-start-1 @max-[480px]:row-start-2 @max-[480px]:pl-(--outline-indent)"
              >
                <OutlineStatus item={item} />
              </div>
              {!hidePriority && (
                <div role="gridcell" className={cn('flex min-w-0 items-center text-xs text-fg-2', FROM_XL)}>
                  {item.priority && !item.isEpic && (
                    <span className="inline-flex items-center gap-1.5">
                      <PriorityIcon priority={item.priority} />
                      {PRIORITY_TEXT[item.priority]}
                    </span>
                  )}
                </div>
              )}
              {columns.map((column) => (
                <div key={column.key} role="gridcell" className={cn('min-w-0 truncate text-xs text-fg-2', FROM_LG)}>{column.render(item)}</div>
              ))}
              <div role="gridcell" className={cn('flex min-w-0 items-center @max-[480px]:col-start-3 @max-[480px]:row-start-1', hasMenu && FROM_SM)} title={item.person?.name ?? 'Unassigned'}>
                {item.person ? (
                  <>
                    {item.person.avatar}
                    <span className="sr-only">{item.person.name}</span>
                  </>
                ) : (
                  <UnassignedAvatar size="xs" />
                )}
              </div>
              <div role="gridcell" className={cn('truncate whitespace-nowrap text-xs tabular-nums @max-[480px]:col-start-2 @max-[480px]:row-start-2', !item.due && FROM_SM, item.late ? 'cal-tone-red font-medium text-[var(--ce-text)]' : 'text-fg-2')}>
                {item.due ?? <span className="text-fg-3">–</span>}
                {item.late && <span className="sr-only"> overdue</span>}
              </div>
              {points && <div role="gridcell" className={cn('text-right text-xs tabular-nums text-fg-2', FROM_XL)}>{item.points ?? '–'}</div>}
              <div role="gridcell" className={cn('flex items-center justify-end @max-[480px]:col-start-3 @max-[480px]:row-span-2 @max-[480px]:row-start-1', !hasMenu && FROM_SM)}>
                {renderMenu?.(item)}
                {!renderMenu && reorder && !row.context && (
                  <ReorderMenu
                    itemLabel={item.key || item.title}
                    canMoveUp={siblingIndex > 0}
                    canMoveDown={siblingIndex >= 0 && siblingIndex < siblings.length - 1}
                    disabledReason={reorder.enabled ? null : reorder.disabledReason}
                    onAction={(action) => runMenuAction(row, action)}
                    revealOnRowHover
                    className="h-6 w-6 max-md:h-11 max-md:w-11"
                  />
                )}
                {onAddChild && item.canAddChild && row.level < MAX_LEVEL && (
                  <button
                    type="button"
                    onClick={() => onAddChild(item)}
                    aria-label={`Add ${item.isEpic ? 'work' : 'child'} to ${item.key}`}
                    title={item.isEpic ? 'Add work' : 'Add child'}
                    className={cn(iconButton, 'ml-0.5', FROM_MD)}
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                )}
                {onAddChild && !(item.canAddChild && row.level < MAX_LEVEL) && hasMenu && <span className={cn('ml-0.5 w-6 shrink-0', FROM_MD)} aria-hidden="true" />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
