import { useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { createWorkDeliveryClient, type RequestListQueue, type WorkRequest } from '../../../api/clients/work/delivery';
import { createWorkContextsClient, type WorkProduct, type WorkProject, type WorkTeamSummary } from '../../../api/clients/work/contexts';
import type { DirectoryEntryResponse } from '../../../api/clients/contacts';
import { useDirectory } from '../../../api/queries/useContacts';
import { useSession } from '../../../auth/SessionContext';
import { useAchilles } from '../../../store/AchillesContext';
import { useWorkQueryClient } from '../../tasks/serverWork/navigation';
import { collectWorkPages } from '../../tasks/serverWork/pages';
import { isRefusedRequestError } from './errors';
import type { ActorInfo } from './permissions';

export function useServerRequestActor(): ActorInfo {
  const app = useAchilles();
  const session = useSession();
  const me = session.me;
  const id = me?.user.id ?? app.currentUser?.id ?? '';
  const name = me?.user.displayName ?? app.currentUser?.name ?? 'Member';
  const orgRole = me?.organization.role ?? app.currentUser?.orgRole ?? 'guest';
  return { id, name, orgRole, isGuest: orgRole === 'guest' };
}

export function useRequestClients() {
  const approvalsTransport = useFeatureTransport('approvals');
  const tasksTransport = useFeatureTransport('tasks');
  const delivery = useMemo(() => createWorkDeliveryClient(approvalsTransport), [approvalsTransport]);
  const contexts = useMemo(() => createWorkContextsClient(tasksTransport), [tasksTransport]);
  return { delivery, contexts };
}

export interface RequestDirectoryState {
  enabled: boolean;
  entries: DirectoryEntryResponse[];
  byId: Map<string, DirectoryEntryResponse>;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}

export function useRequestDirectory(active: boolean): RequestDirectoryState {
  const actor = useServerRequestActor();
  const access = useAccess();
  const enabled = active && !actor.isGuest && access.canAccess('contacts');
  const query = useDirectory({ enabled });
  const entries = enabled ? (query.data ?? []) : [];
  const byId = useMemo(() => new Map(entries.map((entry) => [entry.id, entry])), [entries]);
  return {
    enabled,
    entries,
    byId,
    loading: enabled && query.isLoading,
    failed: enabled && query.isError,
    retry: () => { void query.refetch(); },
  };
}

export interface RequestContextsState {
  projects: WorkProject[];
  teams: WorkTeamSummary[];
  products: WorkProduct[];
  isLoading: boolean;
  failed: boolean;
  retry: () => void;
  productsLoading: boolean;
  productsFailed: boolean;
  retryProducts: () => void;
}

export function useRequestContexts(
  scope: string,
  active: boolean,
  includeProducts: boolean,
): RequestContextsState {
  const access = useAccess();
  const actor = useServerRequestActor();
  const cache = useWorkQueryClient();
  const { contexts } = useRequestClients();
  const enabled = active && !actor.isGuest && access.canAccess('tasks');

  const projectsQuery = useQuery({
    enabled,
    queryKey: ['work', scope, 'serverRequests', 'projects'],
    queryFn: ({ signal }) => collectWorkPages(
      (cursor) => contexts.listProjects({ cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const teamsQuery = useQuery({
    enabled,
    queryKey: ['work', scope, 'serverRequests', 'teams'],
    queryFn: ({ signal }) => collectWorkPages(
      (cursor) => contexts.listWorkTeams({ cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const productsQuery = useQuery({
    enabled: enabled && includeProducts,
    queryKey: ['work', scope, 'serverRequests', 'products'],
    queryFn: ({ signal }) => collectWorkPages(
      (cursor) => contexts.listProducts({ cursor }, signal),
      signal,
    ),
    retry: false,
  }, cache);

  const projects = projectsQuery.isError ? [] : (projectsQuery.data ?? []);
  const teams = teamsQuery.isError ? [] : (teamsQuery.data ?? []);
  const products = productsQuery.isError ? [] : (productsQuery.data ?? []);

  return {
    projects,
    teams,
    products,
    isLoading: enabled && (projectsQuery.isLoading || teamsQuery.isLoading),
    failed: enabled && (projectsQuery.isError || teamsQuery.isError),
    retry: () => {
      void projectsQuery.refetch();
      void teamsQuery.refetch();
    },
    productsLoading: enabled && includeProducts && productsQuery.isLoading,
    productsFailed: enabled && includeProducts && productsQuery.isError,
    retryProducts: () => { void productsQuery.refetch(); },
  };
}

export interface RequestListState {
  requests: WorkRequest[];
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  nextPageError: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
  refetch: () => void;
  isFetching: boolean;
}

export function useRequestList(
  scope: string,
  params: { queue: RequestListQueue; teamId?: string },
  enabled: boolean,
): RequestListState {
  const cache = useWorkQueryClient();
  const { delivery } = useRequestClients();
  const query = useInfiniteQuery({
    enabled,
    queryKey: ['work', scope, 'serverRequests', 'list', params.queue, params.teamId ?? ''],
    queryFn: ({ signal, pageParam }) => delivery.listRequests(
      {
        queue: params.queue,
        ...(params.teamId ? { teamId: params.teamId } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      },
      signal,
    ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    retry: false,
  }, cache);

  const requests = useMemo(() => {
    const seen = new Set<string>();
    const rows: WorkRequest[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const row of page.data) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
      }
    }
    return rows;
  }, [query.data]);

  const refused = query.isError && isRefusedRequestError(query.error);
  const nextPageError =
    query.isFetchNextPageError && !refused && requests.length > 0 ? query.error : null;
  const listError = query.isError && !nextPageError;

  return {
    requests: listError ? [] : requests,
    isLoading: query.isLoading,
    isError: listError,
    error: query.error,
    nextPageError,
    hasNextPage: Boolean(query.hasNextPage),
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: () => { void query.fetchNextPage(); },
    refetch: () => { void query.refetch(); },
    isFetching: query.isFetching,
  };
}
