import { useState } from 'react';
import { useVersionsAtOpen } from '../heldVersion';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemSummary } from '../../../../api/clients/work/items';
import { isWorkConflict, useIdempotencyKey, useWorkApi } from './api';
import { statusLabel } from './labels';
import type { SummaryWithFacets } from './rowModel';
import type { WorkItemChanges } from './types';

export interface ItemMutationsInput {
  isGuest: boolean;
  items: readonly SummaryWithFacets[];
  selectedIds: ReadonlySet<string>;
  clearSelection: () => void;
  announce: (message: string) => void;
  bulkOpen: boolean;
}

/** Board moves and bulk edits: the changes made from the list itself, not from one open item. */
export function useItemMutations({ isGuest, items, selectedIds, clearSelection, announce, bulkOpen }: ItemMutationsInput) {
  const { versionOf, retake } = useVersionsAtOpen(bulkOpen, items);
  const api = useWorkApi();
  const keys = useIdempotencyKey();
  const [boardError, setBoardError] = useState('');
  const [boardPendingId, setBoardPendingId] = useState<string | null>(null);

  const runBoardTransition = async (item: WorkItemSummary, category: string) => {
    if (boardPendingId) return;
    setBoardError('');
    setBoardPendingId(item.id);
    try {
      const detail = await api.items.getWorkItem(item.id);
      const reason =
        detail.typeKey === 'epic'
          ? 'Epic status follows its children.'
          : detail.typeKey === 'approval'
            ? 'Approval status changes through its decision.'
            : detail.isArchived
              ? 'Archived work is read-only.'
              : detail.isBlocked
                ? 'Resolve blockers before moving this work.'
                : !detail.capabilities.canTransition
                  ? 'You cannot change the status of this work.'
                  : null;
      if (reason) {
        setBoardError(`${item.key}: ${reason}`);
        announce(`Move refused. ${reason}`);
        return;
      }
      if (detail.category === category) return;
      const body = { expectedVersion: detail.version, category };
      const updated = await api.items.transitionWorkItem(item.id, body, {
        idempotencyKey: keys.keyFor(body),
      });
      keys.reset();
      api.putDetail(updated);
      await api.invalidate();
      announce(`Moved ${item.key} to ${statusLabel(item.typeKey, category)}.`);
    } catch (caught) {
      if (isWorkConflict(caught)) await api.invalidate();
      setBoardError(`${item.key}: ${formatMutationError(caught)}`);
      announce('Move refused.');
    } finally {
      setBoardPendingId(null);
    }
  };

  const applyBulkEdit = async (changes: WorkItemChanges): Promise<string | null> => {
    if (isGuest) return 'Bulk edit is not available for guests.';
    const selectedItems = items.filter((item) => selectedIds.has(item.id));
    if (selectedItems.length === 0) return 'Select at least one work item in this view.';
    if (selectedItems.length > 100) {
      return 'Bulk edit accepts up to 100 items at a time. Deselect items to continue.';
    }
    const body = {
      targets: selectedItems.map((item) => ({ id: item.id, expectedVersion: versionOf(item) })),
      changes,
    };
    try {
      await api.items.bulkEditWorkItems(body, { idempotencyKey: keys.keyFor(body) });
      keys.reset();
      clearSelection();
      announce(`Updated ${selectedItems.length} ${selectedItems.length === 1 ? 'item' : 'items'}.`);
      await api.invalidate();
      return null;
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        await retake();
        return `${formatMutationError(caught)} Latest versions were loaded; your selection and changes were kept. Review and apply again.`;
      }
      return formatMutationError(caught);
    }
  };

  return { boardError, boardPendingId, runBoardTransition, applyBulkEdit };
}
