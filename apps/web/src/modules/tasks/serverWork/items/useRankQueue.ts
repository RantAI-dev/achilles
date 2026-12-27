import { useCallback, useEffect, useRef, useState } from 'react';
import { formatMutationError } from '../../../../api/errors';
import { applyOrderMove, type RankAnchor } from '../../manualOrder';
import { useWorkApi } from './api';

interface QueuedMove {
  itemId: string;
  itemLabel: string;
  anchor: RankAnchor;
}

/**
 * Serializes manual-order rank moves so rapid moves apply optimistically at once,
 * hit `POST /v1/work-items/{id}/rank` in strict order, and roll back cleanly on refusal.
 */
export function useRankQueue(
  serverIds: readonly string[],
  announce: (message: string) => void,
) {
  const api = useWorkApi();
  const [optimisticIds, setOptimisticIds] = useState<string[] | null>(null);
  const [rankError, setRankError] = useState('');
  const queueRef = useRef<QueuedMove[]>([]);
  const drainingRef = useRef(false);
  const optimisticRef = useRef<string[] | null>(null);
  optimisticRef.current = optimisticIds;
  const serverIdsRef = useRef<readonly string[]>(serverIds);
  serverIdsRef.current = serverIds;

  // Once the server list reflects our optimistic order (and no moves remain), drop the override.
  useEffect(() => {
    if (!optimisticIds || drainingRef.current || queueRef.current.length > 0) return;
    const same =
      optimisticIds.length === serverIds.length &&
      optimisticIds.every((id, index) => serverIds[index] === id);
    if (same) setOptimisticIds(null);
  }, [optimisticIds, serverIds]);

  const drain = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    try {
      while (queueRef.current.length > 0) {
        const next = queueRef.current.shift()!;
        try {
          await api.items.rankWorkItem(next.itemId, next.anchor);
        } catch (caught) {
          queueRef.current = [];
          setOptimisticIds(null);
          const message = formatMutationError(caught);
          setRankError(`${next.itemLabel}: ${message}`);
          announce(`Could not move ${next.itemLabel}. Returned to its previous place.`);
          await api.invalidate();
          return;
        }
      }
      await api.invalidate();
    } finally {
      drainingRef.current = false;
      if (queueRef.current.length > 0) {
        void drain();
      }
    }
  }, [api, announce]);

  const enqueueMove = useCallback(
    (itemId: string, itemLabel: string, anchor: RankAnchor, announcement: string) => {
      const base = optimisticRef.current ?? serverIdsRef.current;
      const next = applyOrderMove(base, itemId, anchor);
      setRankError('');
      setOptimisticIds(next);
      optimisticRef.current = next;
      announce(announcement);
      queueRef.current.push({ itemId, itemLabel, anchor });
      void drain();
    },
    [announce, drain],
  );

  const clearRankError = useCallback(() => setRankError(''), []);

  const orderedItems = useCallback(
    <T extends { id: string }>(items: readonly T[]): T[] => {
      if (!optimisticIds) return [...items];
      const byId = new Map(items.map((item) => [item.id, item]));
      const out: T[] = [];
      const seen = new Set<string>();
      for (const id of optimisticIds) {
        const item = byId.get(id);
        if (item && !seen.has(id)) {
          seen.add(id);
          out.push(item);
        }
      }
      for (const item of items) {
        if (!seen.has(item.id)) out.push(item);
      }
      return out;
    },
    [optimisticIds],
  );

  return {
    rankError,
    clearRankError,
    enqueueMove,
    orderedItems,
  };
}
