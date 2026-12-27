import { useCallback, useMemo, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { isApiError, isRefused } from '../../../../api/errors';
import { createWorkContextsClient } from '../../../../api/clients/work/contexts';
import { createWorkDeliveryClient } from '../../../../api/clients/work/delivery';
import {
  createWorkItemsClient,
  type WorkItemDetail,
  type WorkItemListQuery,
} from '../../../../api/clients/work/items';
import type { Transport } from '../../../../api/http';
import { useWorkQueryClient } from '../navigation';
export { useWorkQueryClient } from '../navigation';
import { useRuntime, useSessionEpoch } from '../../../../api/RuntimeProvider';
import { randomUuid } from '../../../../lib/randomUuid';
import { useAchilles } from '../../../../store/AchillesContext';
import type { WorkScope } from './types';


export function useWorkScope(): WorkScope {
  const app = useAchilles();
  const epoch = useSessionEpoch();
  const orgId = app.organization.id;
  const userId = app.currentUser.id;
  return useMemo(() => ({ epoch, orgId, userId }), [epoch, orgId, userId]);
}

/** Every Work query and mutation sits under the actor- and organization-scoped `work` root. */
export const workKeys = {
  all: ['work'] as const,
  root: (scope: WorkScope) => ['work', scope.epoch, scope.orgId, scope.userId] as const,
  list: (scope: WorkScope, query: WorkItemListQuery) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'list', query] as const,
  detail: (scope: WorkScope, itemId: string) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'detail', itemId] as const,
  workViews: (scope: WorkScope) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'work-views'] as const,
  comments: (scope: WorkScope, itemId: string) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'comments', itemId] as const,
  mentionCandidates: (scope: WorkScope, itemId: string, q: string) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'mention-candidates', itemId, q] as const,
  imageUrl: (scope: WorkScope, itemId: string, blobId: string) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'image-url', itemId, blobId] as const,
  history: (scope: WorkScope, itemId: string) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'history', itemId] as const,
  approvals: (scope: WorkScope, itemId: string) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'items', 'approvals', itemId] as const,
  projects: (scope: WorkScope) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'projects'] as const,
  products: (scope: WorkScope) =>
    ['work', scope.epoch, scope.orgId, scope.userId, 'products'] as const,
};

export function useWorkTransport(): Transport {
  return useRuntime().router.forFeature('tasks');
}

export function useWorkClients() {
  const transport = useWorkTransport();
  return useMemo(() => {
    const items = createWorkItemsClient(transport);
    const contexts = createWorkContextsClient(transport);
    const delivery = createWorkDeliveryClient(transport);
    return { transport, items, contexts, delivery };
  }, [transport]);
}

/** The read policy of existing Work views: refused reads are never retried. */
export function workReadRetry(queryClient: QueryClient) {
  return (
    queryClient.getDefaultOptions().queries?.retry ??
    ((failures: number, error: unknown) =>
      !isRefused(error) &&
      !(isApiError(error) && [400, 401].includes(error.status)) &&
      failures < 3)
  );
}

export function useWorkApi() {
  const clients = useWorkClients();
  const queryClient = useWorkQueryClient();
  const scope = useWorkScope();
  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: workKeys.all }),
    [queryClient],
  );
  const putDetail = useCallback(
    (detail: WorkItemDetail) => {
      // A late answer must not replace a newer copy that was read meanwhile.
      queryClient.setQueryData<WorkItemDetail>(workKeys.detail(scope, detail.id), (old) =>
        old && old.version > detail.version ? old : detail,
      );
    },
    [queryClient, scope],
  );
  return useMemo(
    () => ({ ...clients, queryClient, scope, invalidate, putDetail }),
    [clients, queryClient, scope, invalidate, putDetail],
  );
}

/** Reuses one Idempotency-Key while the same retryable body is submitted again. */
export function useIdempotencyKey() {
  const ref = useRef<{ body: string; key: string } | null>(null);
  const keyFor = useCallback((body: unknown) => {
    const json = JSON.stringify(body);
    if (ref.current?.body === json) return ref.current.key;
    const key = randomUuid();
    ref.current = { body: json, key };
    return key;
  }, []);
  const reset = useCallback(() => {
    ref.current = null;
  }, []);
  return { keyFor, reset };
}

export function isWorkRefused(error: unknown): boolean {
  return isRefused(error) || (isApiError(error) && error.status === 401);
}

export function isWorkConflict(error: unknown): boolean {
  return isApiError(error, 'conflict');
}

export function isGuestUser(role: string): boolean {
  return role === 'guest';
}
