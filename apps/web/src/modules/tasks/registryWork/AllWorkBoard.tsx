import React, { useEffect, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import { focusLost } from '../../../lib/focusLost';
import { formatTaskDueDate, isTaskOverdue } from '../../../lib/taskDates';
import type { TaskItem, TaskProject, TaskStatus, UserProfile } from '../../../types/achilles';
import {
  anchorForAction,
  describeReorderMove,
  type RankAnchor,
  type ReorderAction,
} from '../manualOrder';
import { ReorderMenu } from '../ReorderMenu';
import type { OutlineReorder } from '../workOutline';
import { PersonChip, WorkStatusBadge, WorkTypeIcon } from './Visuals';
import type { CustomWorkType } from './types';
import { directMoveBlocked, flowFor, flowKey, kindOf, stageLabel, statusForStage } from './workflow';
import { isBlocked, isTaskArchived } from './workRules';

const DRAG_TYPE = 'application/x-achilles-work';
const SHARED_LABELS = ['To do', 'In progress', 'In review', 'Done'] as const;

export interface AllWorkBoardProps {
  items: TaskItem[];
  allItems: TaskItem[];
  projects: TaskProject[];
  getUser: (id: string) => UserProfile;
  customTypes: CustomWorkType[];
  /** Left out where the page has no bulk edit. */
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  onOpen: (id: string) => void;
  /** False when the move was refused. */
  onMove: (id: string, status: TaskStatus) => boolean;
  reorder?: OutlineReorder;
  /** Drawn once per group, so empty columns stay short. */
  compact?: boolean;
}

function columnOf(task: TaskItem): number {
  if (task.status === 'declined' || task.status === 'done') return 3;
  if (task.status === 'in_review') return 2;
  if (task.status === 'in_progress') return 1;
  return 0;
}

export const AllWorkBoard: React.FC<AllWorkBoardProps> = ({
  items,
  allItems,
  projects,
  getUser,
  customTypes,
  selectedIds,
  onToggleSelect,
  onOpen,
  onMove,
  reorder,
  compact = false,
}) => {
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [cardDrop, setCardDrop] = useState<{ id: string; place: 'before' | 'after' } | null>(null);
  const movedIdRef = useRef<string | null>(null);
  const selectRefs = useRef(new Map<string, HTMLSelectElement>());

  useEffect(() => {
    const id = movedIdRef.current;
    if (!id) return;
    movedIdRef.current = null;
    // Moving a card remounts its select in the destination column, dropping focus to body.
    if (focusLost()) {
      selectRefs.current.get(id)?.focus({ preventScroll: true });
    }
  }, [items]);
  const keys = new Set(items.map((item) => flowKey(item, customTypes)));
  const common = keys.size === 1 && items.length > 0 ? flowFor(items[0], customTypes) : null;
  const labels: readonly string[] = common ?? SHARED_LABELS;
  return (
    <div className="-mx-1.5 grid min-h-0 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
      {labels.map((label, index) => {
        const columnItems = items.filter((item) => columnOf(item) === index);
        const dragged = dragId ? items.find((item) => item.id === dragId) : undefined;
        const target = dragOver === index && dragged !== undefined && columnOf(dragged) !== index;
        return (
          <section
            key={`${index}-${label}`}
            role="region"
            aria-label={label}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              if (dragOver !== index) setDragOver(index);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragOver((current) => (current === index ? null : current));
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              const id = event.dataTransfer.getData(DRAG_TYPE);
              const task = items.find((item) => item.id === id);
              if (task && columnOf(task) !== index) onMove(id, statusForStage(index));
              setDragOver(null);
              setDragId(null);
            }}
            className={cn(
              compact ? 'min-h-24' : 'min-h-[320px]',
              'flex flex-col gap-2 rounded-xl p-1.5 transition-colors duration-150',
              target && 'bg-hover',
            )}
          >
            <header className="flex h-8 items-center gap-2 px-1.5">
              <h3 className="truncate whitespace-nowrap text-[13px] font-medium text-foreground">{label}</h3>
              <span className="text-[13px] tabular-nums text-fg-3">{columnItems.length}</span>
            </header>
            {columnItems.length === 0 ? (
              <p className="px-1.5 py-2 text-[13px] text-fg-3">{target ? 'Drop here' : 'No work'}</p>
            ) : (
              columnItems.map((task, cardIndex) => {
                const locked = directMoveBlocked(task);
                const archived = isTaskArchived(task, projects);
                const blocked = isBlocked(task, allItems);
                const late = isTaskOverdue(task.dueDate, task.completed, task.status);
                const assignee = task.assigneeId ? getUser(task.assigneeId) : null;
                const currentIndex = columnOf(task);
                const columnIds = columnItems.map((row) => row.id);
                const overCard = cardDrop?.id === task.id;
                const taskLabel = task.key ?? task.title;
                const runCardAction = (action: ReorderAction) => {
                  if (!reorder?.enabled) return;
                  const anchor = anchorForAction(columnIds, task.id, action);
                  if (!anchor) return;
                  const nextPos =
                    action === 'up' ? cardIndex : action === 'down' ? cardIndex + 2 : action === 'top' ? 1 : columnIds.length;
                  reorder.onMove(task.id, taskLabel, anchor, describeReorderMove(taskLabel, action, nextPos, columnIds.length));
                };
                return (
                  <article
                    key={task.id}
                    data-work-id={task.id}
                    onDragOver={(event) => {
                      if (!reorder?.enabled || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
                      const source = dragId ? items.find((item) => item.id === dragId) : undefined;
                      if (!source || source.id === task.id || columnOf(source) !== index) return;
                      event.preventDefault();
                      event.stopPropagation();
                      event.dataTransfer.dropEffect = 'move';
                      const rect = event.currentTarget.getBoundingClientRect();
                      const place = rect.height > 0 && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                      if (cardDrop?.id !== task.id || cardDrop.place !== place) setCardDrop({ id: task.id, place });
                    }}
                    onDragLeave={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setCardDrop((current) => (current?.id === task.id ? null : current));
                      }
                    }}
                    onDrop={(event) => {
                      const sourceId = event.dataTransfer.getData(DRAG_TYPE) || dragId;
                      const source = sourceId ? items.find((item) => item.id === sourceId) : undefined;
                      if (reorder?.enabled && source && source.id !== task.id && columnOf(source) === index) {
                        event.preventDefault();
                        event.stopPropagation();
                        const sourceIdx = columnIds.indexOf(source.id);
                        const place =
                          cardDrop?.id === task.id
                            ? cardDrop.place
                            : sourceIdx >= 0 && sourceIdx < cardIndex
                              ? 'after'
                              : 'before';
                        const anchor: RankAnchor = place === 'after' ? { afterId: task.id } : { beforeId: task.id };
                        const srcLabel = source.key ?? source.title;
                        reorder.onMove(source.id, srcLabel, anchor, describeReorderMove(srcLabel, 'drop'));
                        setCardDrop(null);
                        setDragOver(null);
                        setDragId(null);
                      }
                    }}
                    className={cn(
                      'flex flex-col gap-2 rounded-lg border border-border bg-card p-3 transition-[border-color,opacity] duration-150',
                      dragId === task.id && 'opacity-40',
                      overCard && cardDrop?.place === 'before' && 'border-t-2 border-t-primary',
                      overCard && cardDrop?.place === 'after' && 'border-b-2 border-b-primary',
                    )}
                  >
                    <div className="flex items-start gap-2">
                      {onToggleSelect && <span onClick={(event) => event.stopPropagation()}>
                        <Checkbox
                          checked={selectedIds?.has(task.id) ?? false}
                          disabled={archived}
                          onCheckedChange={(checked) => onToggleSelect(task.id, checked)}
                          aria-label={`Select ${task.key ?? task.title}`}
                        />
                      </span>}
                      <button
                        type="button"
                        draggable={!archived}
                        onDragStart={(event) => {
                          event.dataTransfer.setData(DRAG_TYPE, task.id);
                          event.dataTransfer.effectAllowed = 'move';
                          setDragId(task.id);
                        }}
                        onDragEnd={() => {
                          setDragId(null);
                          setDragOver(null);
                          setCardDrop(null);
                        }}
                        onClick={() => onOpen(task.id)}
                        aria-label={`${task.key ?? ''} ${task.title}`.trim()}
                        className="min-w-0 flex-1 rounded-md text-left outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="flex items-center gap-1.5 text-xs text-fg-3">
                          <WorkTypeIcon kind={kindOf(task)} className="h-3 w-3" />
                          <span className="truncate tabular-nums">{task.key ?? '—'}</span>
                        </span>
                        <span className={cn('mt-1 line-clamp-2 block text-[13.5px] font-medium leading-snug', task.completed ? 'text-fg-3 line-through decoration-border' : 'text-foreground')}>
                          {task.title}
                        </span>
                      </button>
                      {reorder && (
                        <ReorderMenu
                          itemLabel={taskLabel}
                          canMoveUp={cardIndex > 0}
                          canMoveDown={cardIndex < columnItems.length - 1}
                          disabledReason={reorder.enabled ? null : reorder.disabledReason}
                          onAction={runCardAction}
                          className="h-6 w-6 max-md:h-11 max-md:w-11"
                        />
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {stageLabel(task, customTypes) === label ? null : <WorkStatusBadge item={task} customTypes={customTypes} />}
                      {blocked && (
                        <span className="cal-tone-orange inline-flex items-center gap-1 text-xs font-medium text-[var(--ce-text)]">
                          <Lock className="h-3 w-3" />
                          Blocked
                        </span>
                      )}
                      {locked && <span className="text-xs text-fg-3">{locked}</span>}
                    </div>
                    <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      {task.dueDate && (
                        <span className={cn('tabular-nums', late ? 'cal-tone-red font-medium text-[var(--ce-text)]' : 'text-fg-2')}>
                          {formatTaskDueDate(task.dueDate, { completed: task.completed, status: task.status })}
                        </span>
                      )}
                      {task.priority === 'urgent' && <span className="cal-tone-red font-medium text-[var(--ce-text)]">Urgent</span>}
                      <span className="ml-auto inline-flex max-w-[55%]">
                        <PersonChip user={assignee} className="text-xs" />
                      </span>
                    </div>
                    <label className="flex items-center gap-1.5 text-xs text-fg-3">
                      <span className="shrink-0">Status</span>
                      <select
                        ref={(el) => {
                          if (el) selectRefs.current.set(task.id, el);
                          else selectRefs.current.delete(task.id);
                        }}
                        aria-label={`Move ${task.key ?? task.title}`}
                        value={String(currentIndex)}
                        disabled={archived || !!locked}
                        onChange={(event) => {
                          const next = Number(event.target.value);
                          if (next !== currentIndex) {
                            movedIdRef.current = onMove(task.id, statusForStage(next)) ? task.id : null;
                          }
                        }}
                        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:h-11"
                      >
                        {labels.map((optionLabel, optionIndex) => (
                          <option key={optionLabel} value={String(optionIndex)}>
                            {optionLabel}
                          </option>
                        ))}
                      </select>
                    </label>
                  </article>
                );
              })
            )}
          </section>
        );
      })}
    </div>
  );
};
