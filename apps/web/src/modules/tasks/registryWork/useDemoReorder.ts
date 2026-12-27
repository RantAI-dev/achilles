import { useCallback, useMemo } from 'react';
import { reorderDisabledReason, type RankAnchor } from '../manualOrder';
import type { OutlineReorder } from '../workOutline';
import { moveManualRank, useManualRankOrder } from './manualRankStore';

export function useDemoReorder(input: {
  sort: string;
  hasFilter: boolean;
  canEdit: boolean;
  hasExplorerOrder: boolean;
  isGrouped?: boolean;
  isArchivedProject?: boolean;
  visibleIds: readonly string[];
  announce: (message: string) => void;
}) {
  const manualOrder = useManualRankOrder();
  const isManualOrder = input.sort === 'Manual order' && !input.hasExplorerOrder;
  const reason = reorderDisabledReason({
    sort: input.sort,
    hasFilter: input.hasFilter,
    canEdit: input.canEdit,
    hasExplorerOrder: input.hasExplorerOrder,
    isGrouped: input.isGrouped,
    isArchivedProject: input.isArchivedProject,
  });
  const onMove = useCallback(
    (itemId: string, _label: string, anchor: RankAnchor, announcement: string) => {
      moveManualRank(input.visibleIds, itemId, anchor);
      input.announce(announcement);
    },
    [input.visibleIds, input.announce],
  );
  const reorder = useMemo<OutlineReorder | undefined>(
    () => (isManualOrder ? { enabled: !reason, disabledReason: reason, onMove } : undefined),
    [isManualOrder, reason, onMove],
  );
  return { manualOrder, reorder };
}
