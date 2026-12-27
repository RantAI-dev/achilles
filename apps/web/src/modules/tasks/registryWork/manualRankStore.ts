import { useSyncExternalStore } from 'react';
import { registerWorkspaceReset } from '../../../store/resetRegistry';
import { applyOrderMove, type RankAnchor } from '../manualOrder';

let rankOrder: string[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

// One order for the whole organization, as `tasks.rank` on the server: switching person keeps it.
registerWorkspaceReset(() => {
  rankOrder = [];
  emit();
});

export function subscribeManualRank(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getManualRankOrder(): readonly string[] {
  return rankOrder;
}

export function useManualRankOrder(): readonly string[] {
  return useSyncExternalStore(subscribeManualRank, getManualRankOrder, getManualRankOrder);
}

/** Sorts items by the demo manual order; new items without an explicit rank stay at the end. */
export function sortByManualOrder<T extends { id: string }>(
  items: readonly T[],
  orderIds: readonly string[],
): T[] {
  if (orderIds.length === 0) return [...items];
  const index = new Map(orderIds.map((id, i) => [id, i]));
  return items
    .map((item, original) => ({
      item,
      rank: index.get(item.id) ?? Number.MAX_SAFE_INTEGER,
      original,
    }))
    .sort((a, b) => a.rank - b.rank || a.original - b.original)
    .map((entry) => entry.item);
}

/** Applies a manual rank move in demo mode, preserving all other items' relative order. */
export function moveManualRank(
  visibleIds: readonly string[],
  itemId: string,
  anchor: RankAnchor,
): void {
  const base = [...rankOrder];
  const seen = new Set(base);
  for (const id of visibleIds) {
    if (!seen.has(id)) {
      seen.add(id);
      base.push(id);
    }
  }
  rankOrder = applyOrderMove(base, itemId, anchor);
  emit();
}
