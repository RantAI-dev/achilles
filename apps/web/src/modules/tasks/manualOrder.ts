export type RankAnchor = { beforeId: string } | { afterId: string };

export type ReorderAction = 'up' | 'down' | 'top' | 'bottom';

export const RANK_DRAG_TYPE = 'application/x-achilles-work-rank';

/** Moves `itemId` immediately before or after the anchor ID in `ids`. */
export function applyOrderMove(
  ids: readonly string[],
  itemId: string,
  anchor: RankAnchor,
): string[] {
  const anchorId = 'beforeId' in anchor ? anchor.beforeId : anchor.afterId;
  if (!itemId || !anchorId || itemId === anchorId) return [...ids];
  if (!ids.includes(itemId) || !ids.includes(anchorId)) return [...ids];
  const rest = ids.filter((id) => id !== itemId);
  const targetIndex = rest.indexOf(anchorId);
  if (targetIndex < 0) return [...ids];
  const insertAt = 'beforeId' in anchor ? targetIndex : targetIndex + 1;
  rest.splice(insertAt, 0, itemId);
  return rest;
}

/** Computes the visible-neighbour anchor for a keyboard/menu move within an ordered sibling list. */
export function anchorForAction(
  siblingIds: readonly string[],
  itemId: string,
  action: ReorderAction,
): RankAnchor | null {
  const index = siblingIds.indexOf(itemId);
  if (index < 0 || siblingIds.length < 2) return null;
  if (action === 'up') {
    return index > 0 ? { beforeId: siblingIds[index - 1]! } : null;
  }
  if (action === 'down') {
    return index < siblingIds.length - 1 ? { afterId: siblingIds[index + 1]! } : null;
  }
  if (action === 'top') {
    return index > 0 ? { beforeId: siblingIds[0]! } : null;
  }
  return index < siblingIds.length - 1
    ? { afterId: siblingIds[siblingIds.length - 1]! }
    : null;
}

export function reorderDisabledReason(input: {
  sort: string;
  hasFilter: boolean;
  canEdit: boolean;
  hasExplorerOrder?: boolean;
  isGrouped?: boolean;
  hasMorePages?: boolean;
  isSubsetView?: boolean;
  isArchivedProject?: boolean;
  hasColumnSort?: boolean;
}): string | null {
  if (input.isArchivedProject) return 'Archived project is read-only.';
  if (!input.canEdit) return 'You do not have permission to reorder work here.';
  if (input.hasColumnSort) return 'Clear column sort to reorder work.';
  if (input.sort !== 'Manual order' || input.hasExplorerOrder) {
    return 'Switch to Manual order to reorder work.';
  }
  if (input.isGrouped) return 'Turn off grouping to reorder work.';
  if (input.isSubsetView) return 'Open the full project or work list to reorder work.';
  if (input.hasMorePages) return 'Load all work items before reordering.';
  if (input.hasFilter) return 'Clear filters to reorder work.';
  return null;
}

export function describeReorderMove(
  itemLabel: string,
  action: ReorderAction | 'drop',
  newPosition?: number,
  total?: number,
): string {
  const pos =
    newPosition !== undefined && total !== undefined
      ? `, now ${newPosition} of ${total}`
      : '';
  if (action === 'up') return `Moved ${itemLabel} up${pos}.`;
  if (action === 'down') return `Moved ${itemLabel} down${pos}.`;
  if (action === 'top') return `Moved ${itemLabel} to top${pos}.`;
  if (action === 'bottom') return `Moved ${itemLabel} to bottom${pos}.`;
  return `Reordered ${itemLabel}${pos}.`;
}
