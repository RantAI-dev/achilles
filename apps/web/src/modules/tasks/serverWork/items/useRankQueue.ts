import { useCallback, useEffect, useRef, useState } from 'react';
import { formatMutationError } from '../../../../api/errors';
import { applyOrderMove, type RankAnchor } from '../../manualOrder';
import { useWorkApi } from './api';

interface QueuedMove {
  itemId: string;
  itemLabel: string;
  anchor: RankAnchor;
  generation: number;
}

export interface UseRankQueueOptions {
  serverIds: readonly string[];
  isManualOrder: boolean;
  queryKey: string;
  isFetching: boolean;
  announce: (message: string) => void;
}

/**
 * Serializes manual-order rank moves so rapid moves apply optimistically at once,
 * hit `POST /v1/work-items/{id}/rank` in strict order, and roll back cleanly on refusal.
 * Optimistic overrides apply only in Manual order and clear once the queue empties and
 * the refetch settles, or whenever the sort or list query changes.
 */
export function useRankQueue({
  serverIds,
  isManualOrder,
  queryKey,
  isFetching,
  announce,
}: UseRankQueueOptions) {
  const api = useWorkApi();
  const [optimisticIds, setOptimisticIds] = useState<string[] | null>(null);
  const [rankError, setRankError] = useState('');
  const queueRef = useRef<QueuedMove[]>([]);
  const drainingRef = useRef(false);
  const generationRef = useRef(0);
  const optimisticRef = useRef<string[] | null>(null);
  optimisticRef.current = optimisticIds;
  const serverIdsRef = useRef<readonly string[]>(serverIds);
  serverIdsRef.current = serverIds;

  // Clear optimistic override whenever the list query changes or we leave Manual order,
  // but keep queued moves so pending reorders are still sent to the server in order.
  useEffect(() => {
    generationRef.current += 1;
    optimisticRef.current = null;
    setOptimisticIds(null);
  }, [queryKey, isManualOrder]);

  // Once the queue is idle and no refetch is running, never keep a stale optimistic override.
  useEffect(() => {
    if (!optimisticIds || drainingRef.current || queueRef.current.length > 0 || isFetching) return;
    optimisticRef.current = null;
    setOptimisticIds(null);
  }, [optimisticIds, isFetching, serverIds]);

  const drain = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    const startGen = generationRef.current;
    try {
      while (queueRef.current.length > 0) {
        const next = queueRef.current.shift()!;
        try {
          await api.items.rankWorkItem(next.itemId, next.anchor);
        } catch (caught) {
          // Moves made in a later list view do not build on the refused one, so they are still sent.
          queueRef.current = queueRef.current.filter((move) => move.generation !== next.generation);
          if (next.generation === generationRef.current) {
            optimisticRef.current = null;
            setOptimisticIds(null);
          }
          const message = formatMutationError(caught);
          setRankError(`${next.itemLabel}: ${message}`);
          announce(`Could not move ${next.itemLabel}. Returned to its previous place.`);
          await api.invalidate();
          return;
        }
      }
      await api.invalidate();
      if (generationRef.current === startGen && queueRef.current.length === 0) {
        optimisticRef.current = null;
        setOptimisticIds(null);
      }
    } finally {
      drainingRef.current = false;
      if (queueRef.current.length > 0) {
        void drain();
      }
    }
  }, [api, announce]);

  const enqueueMove = useCallback(
    (itemId: string, itemLabel: string, anchor: RankAnchor, announcement: string) => {
      if (!isManualOrder) return;
      const base = optimisticRef.current ?? serverIdsRef.current;
      const next = applyOrderMove(base, itemId, anchor);
      setRankError('');
      setOptimisticIds(next);
      optimisticRef.current = next;
      announce(announcement);
      queueRef.current.push({
        itemId,
        itemLabel,
        anchor,
        generation: generationRef.current,
      });
      void drain();
    },
    [isManualOrder, announce, drain],
  );

  const clearRankError = useCallback(() => setRankError(''), []);

  const orderedItems = useCallback(
    <T extends { id: string }>(items: readonly T[]): T[] => {
      if (!isManualOrder || !optimisticIds) return [...items];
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
    [isManualOrder, optimisticIds],
  );

  return {
    rankError,
    clearRankError,
    enqueueMove,
    orderedItems,
  };
}
