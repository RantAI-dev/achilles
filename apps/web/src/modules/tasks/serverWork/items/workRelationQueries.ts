import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { createWorkCatalogClient } from '../../../../api/clients/work/catalog';
import {
  useWorkClients,
  useWorkQueryClient,
  useWorkScope,
  workKeys,
  workReadRetry,
} from './api';

export const RELATION_PAGE_SIZE = 10;

/** Authorized work candidates from the server search, independent of list filters and loaded pages. */
export function useRelationItemSearch(queryText: string, enabled = true) {
  const { items } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const q = queryText.trim();
  return useInfiniteQuery(
    {
      queryKey: [...workKeys.root(scope), 'relations', 'items', q],
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) =>
        items.listWorkItems(
          {
            q: q || undefined,
            limit: RELATION_PAGE_SIZE,
            sort: 'title',
            archive: 'exclude',
            cursor: pageParam ?? undefined,
          },
          signal,
        ),
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

/** Authorized features for one product from the server search with cursor pagination. */
export function useRelationFeatureSearch(productId: string, queryText: string, enabled = true) {
  const { transport } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  const q = queryText.trim();
  return useInfiniteQuery(
    {
      queryKey: [...workKeys.root(scope), 'relations', 'features', productId, q],
      initialPageParam: null as string | null,
      queryFn: ({ pageParam, signal }) => {
        const catalog = createWorkCatalogClient(transport);
        return catalog.listFeatures(
          productId,
          { q: q || undefined, limit: RELATION_PAGE_SIZE, cursor: pageParam ?? undefined },
          signal,
        );
      },
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: enabled && Boolean(productId),
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}

/** Resolves a linked feature for its visible name; failures fall back to a safe local label. */
export function useRelationFeatureDetail(featureId: string) {
  const { transport } = useWorkClients();
  const scope = useWorkScope();
  const queryClient = useWorkQueryClient();
  return useQuery(
    {
      queryKey: [...workKeys.root(scope), 'relations', 'feature', featureId],
      queryFn: ({ signal }) => createWorkCatalogClient(transport).getFeature(featureId, signal),
      enabled: Boolean(featureId),
      staleTime: 15_000,
      retry: workReadRetry(queryClient),
    },
    queryClient,
  );
}
