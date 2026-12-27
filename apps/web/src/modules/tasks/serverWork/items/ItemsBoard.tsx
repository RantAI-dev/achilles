import React, { useState } from 'react';
import { GripVertical } from 'lucide-react';
import { cn } from '../../../../lib/cn';
import { Checkbox } from '../../../../components/ui/checkbox';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import type { TeamResponse } from '../../../../api/clients/teams';
import type { WorkProject } from '../../../../api/clients/work/contexts';
import type { PersonOption } from './people';
import { personById } from './people';
import {
  anchorForAction,
  describeReorderMove,
  type RankAnchor,
  type ReorderAction,
} from '../../manualOrder';
import { ReorderMenu } from '../../ReorderMenu';
import type { OutlineReorder } from '../../workOutline';
import { BlockedLabel, DueDate, PersonChip, PriorityBadge, WorkType } from './ItemBits';
import { canMoveStage, flowLabels, isTerminal, stageIndex, statusLabel } from './labels';

const DRAG_TYPE = 'application/x-achilles-work';
const SHARED_LABELS = ['To do', 'In progress', 'In review', 'Done'] as const;
const STAGE_CATEGORIES = ['todo', 'in_progress', 'in_review', 'done'] as const;

export interface ItemsBoardProps {
  items: readonly WorkItemSummary[];
  projects: readonly WorkProject[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  transitioningId: string | null;
  onOpen: (id: string) => void;
  onTransition: (item: WorkItemSummary, category: string) => void;
  selectedIds?: ReadonlySet<string>;
  onToggleSelect?: (id: string, checked: boolean) => void;
  reorder?: OutlineReorder;
  /** Drawn once per group, so empty columns stay short. */
  compact?: boolean;
}

function moveBlockedReason(item: WorkItemSummary): string | null {
  if (item.isArchived) return 'Archived work is read-only.';
  if (item.isBlocked) return 'Resolve blockers before moving this work.';
  if (item.typeKey === 'epic') return 'Epic status follows its children.';
  if (item.typeKey === 'approval') return 'Approval status changes through its decision.';
  if (isTerminal(item.category)) return 'Open the item to reopen it with a reason.';
  return null;
}

export const ItemsBoard: React.FC<ItemsBoardProps> = ({
  items,
  people,
  transitioningId,
  onOpen,
  onTransition,
  selectedIds,
  onToggleSelect,
  reorder,
  compact = false,
}) => {
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [cardDrop, setCardDrop] = useState<{ id: string; place: 'before' | 'after' } | null>(null);
  const typeKeys = new Set(items.map((item) => item.typeKey));
  const commonType = typeKeys.size === 1 ? items[0]?.typeKey : undefined;
  const labels: readonly string[] = commonType ? flowLabels(commonType) : SHARED_LABELS;

  return (
    <div className="-mx-1.5 grid min-h-0 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
      {labels.map((label, index) => {
        const columnItems = items.filter((item) => stageIndex(item.category) === index);
        const dragItem = dragId ? items.find((item) => item.id === dragId) : undefined;
        const dragBlocked = dragItem ? moveBlockedReason(dragItem) : null;
        const canDrop = !!dragItem && !dragBlocked && stageIndex(dragItem.category) !== index &&
          canMoveStage(dragItem.typeKey, dragItem.category, STAGE_CATEGORIES[index]!);
        return (
          <section
            key={`${index}-${label}`}
            role="region"
            aria-label={label}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
              if (canDrop) event.preventDefault();
              if (canDrop) {
                event.dataTransfer.dropEffect = 'move';
                if (dragOver !== index) setDragOver(index);
              }
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDragOver((current) => (current === index ? null : current));
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              const id = event.dataTransfer.getData(DRAG_TYPE);
              const item = items.find((row) => row.id === id);
              if (item && !moveBlockedReason(item) && stageIndex(item.category) !== index &&
                  canMoveStage(item.typeKey, item.category, STAGE_CATEGORIES[index]!)) {
                onTransition(item, STAGE_CATEGORIES[index]!);
              }
              setDragOver(null);
              setDragId(null);
            }}
            className={cn(
              compact ? 'min-h-24' : 'min-h-[280px]',
              'flex flex-col gap-2 rounded-xl p-1.5 transition-colors duration-150',
              dragOver === index && canDrop && 'bg-hover',
            )}
          >
            <header className="flex h-8 items-center gap-2 px-1.5">
              <h3 className="truncate whitespace-nowrap text-[13px] font-medium text-foreground">{label}</h3>
              <span className="text-[13px] tabular-nums text-fg-3">{columnItems.length}</span>
            </header>
            {columnItems.length === 0 ? (
              <p className="px-1.5 py-2 text-[13px] text-fg-3">
                {dragOver === index && canDrop ? 'Drop here' : 'No work'}
              </p>
            ) : (
              columnItems.map((item, cardIndex) => {
                const lockedReason = moveBlockedReason(item);
                const pending = transitioningId === item.id;
                const disabled = !!lockedReason || pending;
                const assignee = personById(people, item.assigneeId);
                const columnValue = item.category;
                const isStageCategory = (STAGE_CATEGORIES as readonly string[]).includes(item.category);
                const columnIds = columnItems.map((row) => row.id);
                const canDragCard = (!lockedReason && !pending) || Boolean(reorder?.enabled && !item.isArchived && !pending);
                const overCard = cardDrop?.id === item.id;
                const runCardAction = (action: ReorderAction) => {
                  if (!reorder?.enabled) return;
                  const anchor = anchorForAction(columnIds, item.id, action);
                  if (!anchor) return;
                  const nextPos =
                    action === 'up' ? cardIndex : action === 'down' ? cardIndex + 2 : action === 'top' ? 1 : columnIds.length;
                  reorder.onMove(item.id, item.key, anchor, describeReorderMove(item.key, action, nextPos, columnIds.length));
                };
                return (
                  <article
                    key={item.id}
                    data-work-id={item.id}
                    onDragOver={(event) => {
                      if (!reorder?.enabled || !event.dataTransfer.types.includes(DRAG_TYPE)) return;
                      const source = dragId ? items.find((row) => row.id === dragId) : undefined;
                      if (!source || source.id === item.id || stageIndex(source.category) !== index) return;
                      event.preventDefault();
                      event.stopPropagation();
                      event.dataTransfer.dropEffect = 'move';
                      const rect = event.currentTarget.getBoundingClientRect();
                      const place = rect.height > 0 && event.clientY > rect.top + rect.height / 2 ? 'after' : 'before';
                      if (cardDrop?.id !== item.id || cardDrop.place !== place) setCardDrop({ id: item.id, place });
                    }}
                    onDragLeave={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                        setCardDrop((current) => (current?.id === item.id ? null : current));
                      }
                    }}
                    onDrop={(event) => {
                      const sourceId = event.dataTransfer.getData(DRAG_TYPE) || dragId;
                      const source = sourceId ? items.find((row) => row.id === sourceId) : undefined;
                      if (reorder?.enabled && source && source.id !== item.id && stageIndex(source.category) === index) {
                        event.preventDefault();
                        event.stopPropagation();
                        const sourceIdx = columnIds.indexOf(source.id);
                        const place =
                          cardDrop?.id === item.id
                            ? cardDrop.place
                            : sourceIdx >= 0 && sourceIdx < cardIndex
                              ? 'after'
                              : 'before';
                        const anchor: RankAnchor = place === 'after' ? { afterId: item.id } : { beforeId: item.id };
                        reorder.onMove(source.id, source.key, anchor, describeReorderMove(source.key, 'drop'));
                        setCardDrop(null);
                        setDragOver(null);
                        setDragId(null);
                      }
                    }}
                    className={cn(
                      'flex flex-col gap-2 rounded-lg border border-border bg-card p-3 transition-[border-color,opacity] duration-150',
                      dragId === item.id && 'opacity-40',
                      selectedIds?.has(item.id) && 'border-primary/50 bg-primary/5',
                      overCard && cardDrop?.place === 'before' && 'border-t-2 border-t-primary',
                      overCard && cardDrop?.place === 'after' && 'border-b-2 border-b-primary',
                    )}
                  >
                    <div className="flex items-start gap-2">
                      {onToggleSelect && (
                        <span className="mt-0.5 inline-flex">
                          <Checkbox
                            checked={selectedIds?.has(item.id) ?? false}
                            onCheckedChange={(checked) => onToggleSelect(item.id, checked)}
                            aria-label={`Select ${item.key}`}
                          />
                        </span>
                      )}
                      {canDragCard ? (
                        <button
                          type="button"
                          draggable
                          onDragStart={(event) => {
                            event.dataTransfer.setData(DRAG_TYPE, item.id);
                            event.dataTransfer.effectAllowed = 'move';
                            setDragId(item.id);
                          }}
                          onDragEnd={() => {
                            setDragId(null);
                            setDragOver(null);
                            setCardDrop(null);
                          }}
                          aria-label={`Drag ${item.key}`}
                          className="mt-0.5 inline-flex h-6 w-5 shrink-0 cursor-grab items-center justify-center rounded text-fg-3 pointer-coarse:hidden hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                        >
                          <GripVertical className="h-4 w-4" aria-hidden="true" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => onOpen(item.id)}
                        aria-label={`${item.key} ${item.title}`.trim()}
                        className="min-w-0 flex-1 rounded-md text-left outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <span className="flex items-center gap-1.5 text-xs text-fg-3">
                          <WorkType typeKey={item.typeKey} className="text-xs" />
                          <span className="truncate tabular-nums">· {item.key}</span>
                        </span>
                        <span
                          className={cn(
                            'mt-1 line-clamp-2 block text-[13.5px] font-medium leading-snug',
                            item.category === 'done' || item.category === 'declined'
                              ? 'text-fg-3 line-through decoration-border'
                              : 'text-foreground',
                          )}
                        >
                          {item.title}
                        </span>
                      </button>
                      {reorder && (
                        <ReorderMenu
                          itemLabel={item.key}
                          canMoveUp={cardIndex > 0}
                          canMoveDown={cardIndex < columnItems.length - 1}
                          disabledReason={reorder.enabled ? null : reorder.disabledReason}
                          onAction={runCardAction}
                          className="h-6 w-6 max-md:h-11 max-md:w-11"
                        />
                      )}
                    </div>
                    <BlockedLabel blocked={item.isBlocked} restricted={item.hasRestrictedBlockers} />
                    <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      {item.dueOn && <DueDate value={item.dueOn} category={item.category} className="text-xs" />}
                      {item.priority === 'urgent' && <PriorityBadge priority="urgent" className="text-xs" />}
                      <span className="ml-auto inline-flex max-w-[60%]">
                        <PersonChip person={assignee} unassigned={!item.assigneeId} className="text-xs" />
                      </span>
                    </div>
                    <label
                      className="flex min-h-9 items-center gap-1.5 text-xs text-fg-3 max-md:min-h-11"
                      title={lockedReason ?? undefined}
                    >
                      <span className="shrink-0">Status</span>
                      <select
                        aria-label={`Move ${item.key}`}
                        value={columnValue}
                        disabled={disabled}
                        onChange={(event) => {
                          const next = event.target.value;
                          if (next !== columnValue && canMoveStage(item.typeKey, columnValue, next)) onTransition(item, next);
                        }}
                        className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 max-md:h-11"
                      >
                        {(STAGE_CATEGORIES as readonly string[]).map((category, optionIndex) => (
                          <option key={category} value={category} disabled={!canMoveStage(item.typeKey, columnValue, category)}>
                            {flowLabels(item.typeKey)[optionIndex]}
                          </option>
                        ))}
                        {!isStageCategory && (
                          <option value={item.category}>{statusLabel(item.typeKey, item.category)}</option>
                        )}
                      </select>
                    </label>
                    {lockedReason && (
                      <p className={cn('text-xs text-fg-3', isTerminal(item.category) && 'sr-only')}>{lockedReason}</p>
                    )}
                    {pending && <p className="text-xs text-fg-3">Moving…</p>}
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
