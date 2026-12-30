import { useCallback, useMemo, useRef } from 'react';
import { useQueries, useQuery, type QueryClient } from '@tanstack/react-query';
import { useAccess } from '../../../../api/AccessProvider';
import { useFeatureTransport } from '../../../../api/RuntimeProvider';
import { createWorkContextsClient } from '../../../../api/clients/work/contexts';
import { createWorkItemsClient, type WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import { randomUuid } from '../../../../lib/randomUuid';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import { useLiveRefresh } from '../liveRefresh';
import {
  createWorkCatalogClient,
  type FeatureDetail,
  type FeatureSummary,
  type GoalDetail,
  type InitiativeDetail,
  type MetricDetail,
  type MetricObservation,
  type Opportunity,
  type OpportunityEvidence,
  type ProductArea,
  type ReleaseDetail,
} from './client';

export function useCatalogApi() {
  const access = useAccess();
  const transport = useFeatureTransport('tasks');
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const clients = useMemo(
    () => ({
      catalog: createWorkCatalogClient(transport),
      contexts: createWorkContextsClient(transport),
      items: createWorkItemsClient(transport),
    }),
    [transport],
  );
  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ['work'] }),
    [queryClient],
  );
  return {
    enabled: access.route('tasks') === 'api',
    scope,
    queryClient,
    invalidate,
    ...clients,
  };
}

/** Reuses one Idempotency-Key while an identical body is retried; call reset after success. */
export function useIdempotencyKey() {
  const ref = useRef<{ body: string; key: string } | null>(null);
  const keyFor = useCallback((body: unknown) => {
    const signature = JSON.stringify(body);
    if (ref.current?.body === signature) return ref.current.key;
    const key = randomUuid();
    ref.current = { body: signature, key };
    return key;
  }, []);
  const reset = useCallback(() => {
    ref.current = null;
  }, []);
  return { keyFor, reset };
}

export function useAreasQuery(productId: string) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<ProductArea[]>(
    {
      enabled: enabled && Boolean(productId),
      queryKey: ['work', scope, 'catalog', 'areas', productId],
      queryFn: ({ signal }) =>
        collectWorkPages<ProductArea>(
          (cursor) => catalog.listAreas(productId, { cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useFeaturesQuery(productId: string, includeRetired: boolean) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('page', queryClient);
  return useQuery<FeatureSummary[]>(
    {
      enabled: enabled && Boolean(productId),
      ...live,
      queryKey: ['work', scope, 'catalog', 'features', productId, includeRetired],
      queryFn: ({ signal }) =>
        collectWorkPages<FeatureSummary>(
          (cursor) =>
            catalog.listFeatures(
              productId,
              { includeRetired: includeRetired || undefined, cursor },
              signal,
            ),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useFeatureDetailQuery(featureId: string | null) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('page', queryClient);
  return useQuery<FeatureDetail>(
    {
      enabled: enabled && Boolean(featureId),
      ...live,
      queryKey: ['work', scope, 'catalog', 'feature', featureId],
      queryFn: ({ signal }) => catalog.getFeature(featureId!, signal),
      retry: false,
    },
    queryClient,
  );
}

export function useProjectsQuery() {
  const { enabled, scope, contexts } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<WorkProject[]>(
    {
      enabled,
      queryKey: ['work', scope, 'catalog', 'projects'],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkProject>(
          (cursor) => contexts.listProjects({ cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useProductsQuery() {
  const { enabled, scope, contexts } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<WorkProduct[]>(
    {
      enabled,
      queryKey: ['work', scope, 'catalog', 'products'],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkProduct>(
          (cursor) => contexts.listProducts({ cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export interface LinkedProject {
  project: WorkProject;
  linkId: string;
  mode: string;
  itemIds: string[];
}

export function useLinkedProjects(productId: string) {
  const { enabled, scope, contexts } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  const projectsQuery = useProjectsQuery();
  const projects = projectsQuery.data ?? [];
  const linkQueries = useQueries(
    {
      queries: projects.map((project) => ({
        queryKey: ['work', scope, 'catalog', 'projectLinks', project.id],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          collectWorkPages(
            (cursor) => contexts.listProjectProductLinks(project.id, { cursor }, signal),
            signal,
          ),
        retry: false,
        enabled: enabled && Boolean(project.id),
        staleTime: 0,
      })),
    },
    queryClient,
  );
  const entries: LinkedProject[] = [];
  const linkErrors: unknown[] = [];
  projects.forEach((project, index) => {
    const result = linkQueries[index];
    if (result?.isError) linkErrors.push(result.error);
    const link = result?.data?.find((row) => row.productId === productId);
    if (link) entries.push({ project, linkId: link.id, mode: link.mode, itemIds: link.itemIds });
  });
  const linksPending = projects.length > 0 && linkQueries.some((result) => result?.isPending);
  const anyLinkSuccess = linkQueries.some((result) => result?.isSuccess);
  const linksAllFailed =
    projects.length > 0 && linkQueries.length > 0 && linkQueries.every((result) => result?.isError);
  const isError = projectsQuery.isError || linksAllFailed;
  const error = projectsQuery.isError ? projectsQuery.error : linksAllFailed ? linkErrors[0] : null;
  return {
    projects,
    entries,
    isError,
    error,
    isPending: projectsQuery.isPending || (projectsQuery.isSuccess && linksPending && !anyLinkSuccess),
    isSuccess: projectsQuery.isSuccess && !linksPending && !linksAllFailed,
    refetch: async () => {
      if (projectsQuery.isError) await projectsQuery.refetch();
      await Promise.all(linkQueries.map((result) => result?.refetch?.()));
    },
  };
}

export function useProductWorkQuery(productId: string) {
  const { enabled, scope, items } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<WorkItemSummary[]>(
    {
      enabled: enabled && Boolean(productId),
      queryKey: ['work', scope, 'catalog', 'productWork', productId],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkItemSummary>(
          (cursor) => items.listWorkItems({ productId, cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useFeatureWorkQuery(featureIds: readonly string[]) {
  const { enabled, scope, items } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  const sorted = useMemo(() => [...featureIds].sort(), [featureIds]);
  const signature = sorted.join(',');
  const live = useLiveRefresh('page', queryClient);
  return useQuery<WorkItemSummary[]>(
    {
      enabled: enabled && sorted.length > 0,
      ...live,
      queryKey: ['work', scope, 'catalog', 'featureWork', signature],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkItemSummary>(
          (cursor) =>
            items.listWorkItems(
              {
                featureId: sorted.length === 1 ? sorted[0] : sorted,
                cursor,
              },
              signal,
            ),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useProjectItemsQuery(projectId: string) {
  const { enabled, scope, items } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<WorkItemSummary[]>(
    {
      enabled: enabled && Boolean(projectId),
      queryKey: ['work', scope, 'catalog', 'projectItems', projectId],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkItemSummary>(
          (cursor) => items.listWorkItems({ projectId, cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useOpportunitiesQuery(productId: string) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<Opportunity[]>(
    {
      enabled: enabled && Boolean(productId),
      queryKey: ['work', scope, 'catalog', 'opportunities', productId],
      queryFn: ({ signal }) =>
        collectWorkPages<Opportunity>(
          (cursor) => catalog.listOpportunities(productId, { cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useOpportunityEvidenceQuery(opportunityId: string | null) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<OpportunityEvidence[]>(
    {
      enabled: enabled && Boolean(opportunityId),
      queryKey: ['work', scope, 'catalog', 'evidence', opportunityId],
      queryFn: ({ signal }) =>
        collectWorkPages<OpportunityEvidence>(
          (cursor) => catalog.listOpportunityEvidence(opportunityId!, { cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useReleasesQuery(productId: string) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<ReleaseDetail[]>(
    {
      enabled: enabled && Boolean(productId),
      queryKey: ['work', scope, 'catalog', 'releases', productId],
      queryFn: ({ signal }) =>
        collectWorkPages<ReleaseDetail>(
          (cursor) => catalog.listReleases(productId, { cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useMetricObservationsQuery(metricId: string) {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<MetricObservation[]>(
    {
      enabled: enabled && Boolean(metricId),
      queryKey: ['work', scope, 'catalog', 'observations', metricId],
      queryFn: ({ signal }) =>
        collectWorkPages<MetricObservation>(
          (cursor) => catalog.listObservations(metricId, { cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useGoalsQuery() {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<GoalDetail[]>(
    {
      enabled,
      queryKey: ['work', scope, 'catalog', 'goals'],
      queryFn: ({ signal }) =>
        collectWorkPages<GoalDetail>((cursor) => catalog.listGoals({ cursor }, signal), signal),
      retry: false,
    },
    queryClient,
  );
}

export function useInitiativesQuery() {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<InitiativeDetail[]>(
    {
      enabled,
      queryKey: ['work', scope, 'catalog', 'initiatives'],
      queryFn: ({ signal }) =>
        collectWorkPages<InitiativeDetail>(
          (cursor) => catalog.listInitiatives({ cursor }, signal),
          signal,
        ),
      retry: false,
    },
    queryClient,
  );
}

export function useMetricsQuery() {
  const { enabled, scope, catalog } = useCatalogApi();
  const queryClient = useWorkQueryClient();
  return useQuery<MetricDetail[]>(
    {
      enabled,
      queryKey: ['work', scope, 'catalog', 'metrics'],
      queryFn: ({ signal }) =>
        collectWorkPages<MetricDetail>((cursor) => catalog.listMetrics({ cursor }, signal), signal),
      retry: false,
    },
    queryClient,
  );
}

export function invalidateWork(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: ['work'] });
}
