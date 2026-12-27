import React, { useState } from 'react';
import { GripVertical } from 'lucide-react';
import { useIsPhone } from '../../../lib/phone';
import { cn } from '../../../lib/cn';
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
import { TypeCheck } from './TypeCheck';
import { OutlineStatus, ProjectCell, TeamCell, type OutlineItem, type OutlineReorder } from './WorkOutline';

export interface TableColumn {
  key: string;
  label: string;
  width: number;
  /** On by default, so it gives way first when the list is narrow. */
  wide?: boolean;
  render: (item: OutlineItem) => React.ReactNode;
}

export interface WorkTableProps {
  label: string;
  items: readonly OutlineItem[];
  onOpen: (id: string) => void;
  /** The page already names it, so every row would repeat the same value. */
  hideProject?: boolean;
  hideTeam?: boolean;
  /** Columns the person switched on in Display. */
  columns?: readonly TableColumn[];
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  reorder?: OutlineReorder;
}

export const priorityColumn: TableColumn = {
  key: 'priority',
  label: 'Priority',
  width: 96,
  wide: true,
  render: ({ priority }) =>
    priority ? (
      <span className="inline-flex items-center gap-1.5">
        <PriorityIcon priority={priority} />
        {PRIORITY_TEXT[priority]}
      </span>
    ) : '–',
};

/** The title takes what the fixed columns leave, but never less than this. */
const TITLE_MIN = 260;
const WIDTH = { project: 152, team: 136, status: 132, owner: 68, due: 100 };
const FROM_MEDIUM = '@max-[700px]:hidden';
const FROM_WIDE = '@max-[980px]:hidden';

const Head: React.FC<{ children: React.ReactNode; width?: number; className?: string }> = ({ children, width, className }) => (
  <th scope="col" style={{ width }} className={cn('whitespace-nowrap px-2 py-2 text-xs font-normal text-fg-3', className)}>
    {children}
  </th>
);

const Cell: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <td className={cn('truncate px-2 py-1.5 align-middle text-[13px] text-fg-2', className)}>{children}</td>
);

/** "WEB-104 · Bug · WEB-100 · 1/2": what the row is and where it sits. */
const Facts: React.FC<{ item: OutlineItem }> = ({ item }) => (
  <span className="block truncate text-xs text-fg-3">
    <span className="tabular-nums">{item.key}</span>
    {` · ${item.kind}`}
    {item.parentLabel && <><span aria-hidden="true"> · </span><span className="sr-only">, below </span><span className="tabular-nums">{item.parentLabel}</span></>}
    {!!item.progress?.total && <><span aria-hidden="true"> · </span><span className="tabular-nums">{`${item.progress.done}/${item.progress.total} done`}</span></>}
  </span>
);

const titleClass =
  'block max-w-full truncate rounded-sm text-left text-[13.5px] font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer';
const dueClass = (item: OutlineItem) =>
  cn('whitespace-nowrap tabular-nums', item.late ? 'cal-tone-red font-medium text-[var(--ce-text)]' : item.due ? 'text-fg-2' : 'text-fg-3');

const PhoneList: React.FC<WorkTableProps> = ({ label, items, onOpen, hideProject, selectedIds, onToggleSelect, reorder }) => {
  const ids = items.map((row) => row.id);
  const runAction = (item: OutlineItem, index: number, action: ReorderAction) => {
    if (!reorder?.enabled) return;
    const anchor = anchorForAction(ids, item.id, action);
    if (!anchor) return;
    const nextPos = action === 'up' ? index : action === 'down' ? index + 2 : action === 'top' ? 1 : ids.length;
    const labelText = item.key || item.title;
    reorder.onMove(item.id, labelText, anchor, describeReorderMove(labelText, action, nextPos, ids.length));
  };
  return (
    <ul aria-label={label} className="divide-y divide-border border-y border-border">
      {items.map((item, index) => (
        <li key={item.id} data-work-id={item.id} className="group/row flex min-w-0 items-start gap-2.5 py-3">
          <span className="pt-0.5">
            <TypeCheck kind={item.kind} itemKey={item.key} selected={selectedIds?.has(item.id)} selecting={!!selectedIds?.size}
              onToggle={onToggleSelect && ((checked) => onToggleSelect(item.id, checked))} />
          </span>
          <button
            type="button"
            aria-label={item.title}
            onClick={() => onOpen(item.id)}
            className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <span className="text-sm font-medium leading-snug [overflow-wrap:anywhere]">{item.title}</span>
            <span className="w-full"><Facts item={item} /></span>
            <span className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-fg-2">
              <OutlineStatus item={item} />
              {item.due && <span className={dueClass(item)}>{item.due}</span>}
              {!hideProject && item.project && <span className="min-w-0 truncate">{item.project.name}</span>}
            </span>
          </button>
          {reorder && (
            <ReorderMenu
              itemLabel={item.key || item.title}
              canMoveUp={index > 0}
              canMoveDown={index < items.length - 1}
              disabledReason={reorder.enabled ? null : reorder.disabledReason}
              onAction={(action) => runAction(item, index, action)}
            />
          )}
        </li>
      ))}
    </ul>
  );
};

/** A flat list of work from any project, two lines a row: the title, then what it is. */
export const WorkTable: React.FC<WorkTableProps> = (props) => {
  const { label, items, onOpen, hideProject, hideTeam, columns = [], selectedIds, onToggleSelect, reorder } = props;
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; place: 'before' | 'after' } | null>(null);
  if (useIsPhone()) return <PhoneList {...props} />;
  const ids = items.map((row) => row.id);
  const runAction = (item: OutlineItem, index: number, action: ReorderAction) => {
    if (!reorder?.enabled) return;
    const anchor = anchorForAction(ids, item.id, action);
    if (!anchor) return;
    const nextPos = action === 'up' ? index : action === 'down' ? index + 2 : action === 'top' ? 1 : ids.length;
    const labelText = item.key || item.title;
    reorder.onMove(item.id, labelText, anchor, describeReorderMove(labelText, action, nextPos, ids.length));
  };
  const widthOf = (some: readonly TableColumn[]) => some.reduce((sum, column) => sum + column.width, 0);
  const extra = widthOf(columns.filter((column) => !column.wide));
  const minWidth = TITLE_MIN + WIDTH.status + WIDTH.owner + WIDTH.due + extra + (hideProject ? 0 : WIDTH.project) + (reorder ? 40 : 0);
  const minWidthWide = minWidth + widthOf(columns.filter((column) => column.wide)) + (hideTeam ? 0 : WIDTH.team);
  return (
    <div className="@container min-w-0 max-w-full overflow-x-auto">
      <table
        aria-label={label}
        // Fixed widths, so the columns of one group line up with those of the next.
        className="w-full min-w-(--table-min) table-fixed border-collapse text-left @max-[700px]:min-w-0 @min-[980px]:min-w-(--table-min-wide)"
        // Team and priority only show from 980px, so only then does the table need room for them.
        style={{ '--table-min': `${minWidth}px`, '--table-min-wide': `${minWidthWide}px` } as React.CSSProperties}
      >
        <thead className="border-b border-border">
          <tr>
            <Head className="pl-1.5">Work item</Head>
            {!hideProject && <Head width={WIDTH.project} className={FROM_MEDIUM}>Project</Head>}
            {!hideTeam && <Head width={WIDTH.team} className={FROM_WIDE}>Team</Head>}
            <Head width={WIDTH.status}>Status</Head>
            {columns.map((column) => <Head key={column.key} width={column.width} className={column.wide ? FROM_WIDE : FROM_MEDIUM}>{column.label}</Head>)}
            <Head width={WIDTH.owner}>Owner</Head>
            <Head width={WIDTH.due}>Due</Head>
            {reorder && <Head width={40}><span className="sr-only">Order</span></Head>}
          </tr>
        </thead>
        <tbody>
          {items.map((item, index) => {
            const selected = selectedIds?.has(item.id) ?? false;
            const overHere = dropTarget?.id === item.id;
            return (
              <tr
                key={item.id}
                data-work-id={item.id}
                onClick={() => onOpen(item.id)}
                onDragOver={(event) => {
                  if (!reorder?.enabled || !event.dataTransfer.types.includes(RANK_DRAG_TYPE)) return;
                  if (dragId === item.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const rect = event.currentTarget.getBoundingClientRect();
                  const place = rect.height > 0 && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                  if (dropTarget?.id !== item.id || dropTarget.place !== place) setDropTarget({ id: item.id, place });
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
                  const source = sourceId ? items.find((row) => row.id === sourceId) : undefined;
                  if (reorder?.enabled && source && source.id !== item.id) {
                    const sourceIdx = ids.indexOf(source.id);
                    const place =
                      dropTarget?.id === item.id
                        ? dropTarget.place
                        : sourceIdx >= 0 && sourceIdx < index
                          ? 'after'
                          : 'before';
                    const anchor: RankAnchor = place === 'after' ? { afterId: item.id } : { beforeId: item.id };
                    const labelText = source.key || source.title;
                    reorder.onMove(source.id, labelText, anchor, describeReorderMove(labelText, 'drop'));
                  }
                  setDropTarget(null);
                  setDragId(null);
                }}
                className={cn(
                  'group/row cursor-pointer border-b border-border transition-colors duration-150 hover:bg-hover',
                  selected && 'bg-primary/5',
                  dragId === item.id && 'opacity-40',
                  overHere && dropTarget?.place === 'before' && 'border-t-2 border-t-primary',
                  overHere && dropTarget?.place === 'after' && 'border-b-2 border-b-primary',
                )}
              >
                <td className="py-2 pl-1.5 pr-3">
                  <span className="flex min-w-0 items-center gap-3">
                    {reorder &&
                      (reorder.enabled && items.length > 1 ? (
                        <button
                          type="button"
                          draggable
                          onClick={(event) => event.stopPropagation()}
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
                    <TypeCheck kind={item.kind} itemKey={item.key} selected={selected} selecting={!!selectedIds?.size}
                      onToggle={onToggleSelect && ((checked) => onToggleSelect(item.id, checked))} />
                    <span className="min-w-0 flex-1">
                      <button
                        type="button"
                        title={item.title}
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(item.id);
                        }}
                        className={titleClass}
                      >
                        {item.title}
                      </button>
                      <Facts item={item} />
                    </span>
                  </span>
                </td>
                {!hideProject && <Cell className={FROM_MEDIUM}><ProjectCell project={item.project} /></Cell>}
                {!hideTeam && <Cell className={FROM_WIDE}><TeamCell name={item.team} tone={item.teamTone} /></Cell>}
                <Cell><OutlineStatus item={item} /></Cell>
                {columns.map((column) => <Cell key={column.key} className={cn('text-xs', column.wide ? FROM_WIDE : FROM_MEDIUM)}>{column.render(item)}</Cell>)}
                <Cell>
                  {item.person ? (
                    <span title={item.person.name}>
                      {item.person.avatar}
                      <span className="sr-only">{item.person.name}</span>
                    </span>
                  ) : (
                    <UnassignedAvatar size="xs" />
                  )}
                </Cell>
                <Cell className={dueClass(item)}>
                  {item.due ?? '–'}
                  {item.late && <span className="sr-only"> overdue</span>}
                </Cell>
                {reorder && (
                  <td className="px-1 py-1.5 text-right align-middle" onClick={(event) => event.stopPropagation()}>
                    <ReorderMenu
                      itemLabel={item.key || item.title}
                      canMoveUp={index > 0}
                      canMoveDown={index < items.length - 1}
                      disabledReason={reorder.enabled ? null : reorder.disabledReason}
                      onAction={(action) => runAction(item, index, action)}
                      revealOnRowHover
                    />
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
