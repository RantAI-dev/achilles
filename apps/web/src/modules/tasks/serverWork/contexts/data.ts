import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccess } from '../../../../api/AccessProvider';
import { useFeatureTransport, useSessionEpoch } from '../../../../api/RuntimeProvider';
import {
  createWorkContextsClient,
  type ContributorRow,
  type ProjectProductLinkView,
  type TeamContextRow,
  type TeamRosterRow,
  type WorkProduct,
  type WorkProject,
  type WorkTeamSummary,
} from '../../../../api/clients/work/contexts';
import { createWorkItemsClient, type WorkItemSummary } from '../../../../api/clients/work/items';
import { dirKeys, useDirectoryQueryClient } from '../../../../api/queries/queryKeys';
import { useServerNavigation, useWorkQueryClient } from '../navigation';
import { collectWorkPages } from '../pages';
import { useLiveRefresh } from '../liveRefresh';

export type RosterKind = 'project' | 'product';

export function useWorkApi() {
  const nav = useServerNavigation();
  const access = useAccess();
  const transport = useFeatureTransport('tasks');
  const client = useMemo(() => createWorkContextsClient(transport), [transport]);
  const items = useMemo(() => createWorkItemsClient(transport), [transport]);
  const queryClient = useWorkQueryClient();
  const enabled = access.route('tasks') === 'api';
  return { nav, enabled, scope: nav.scope, client, items, queryClient };
}

export function useInvalidateWork() {
  const queryClient = useWorkQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ['work'] });
}

export function useInvalidateDirectory() {
  const queryClient = useDirectoryQueryClient();
  const epoch = useSessionEpoch();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: dirKeys.teams(epoch) }),
      queryClient.invalidateQueries({ queryKey: dirKeys.directory(epoch) }),
    ]);
}

export function useProductsQuery() {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('page', queryClient);
  return useQuery<WorkProduct[]>(
    {
      enabled,
      ...live,
      queryKey: ['work', scope, 'products'],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkProduct>(
          (cursor) => client.listProducts({ cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useProjectsQuery() {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  const live = useLiveRefresh('page', queryClient);
  return useQuery<WorkProject[]>(
    {
      enabled,
      ...live,
      queryKey: ['work', scope, 'projects'],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkProject>(
          (cursor) => client.listProjects({ cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useProjectLinksQuery(projectId: string) {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  return useQuery<ProjectProductLinkView[]>(
    {
      enabled: enabled && Boolean(projectId),
      queryKey: ['work', scope, 'projectLinks', projectId],
      queryFn: ({ signal }) =>
        collectWorkPages<ProjectProductLinkView>(
          (cursor) => client.listProjectProductLinks(projectId, { cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useProjectItemsQuery(projectId: string) {
  const { enabled, scope, items } = useWorkApi();
  const queryClient = useWorkQueryClient();
  return useQuery<WorkItemSummary[]>(
    {
      enabled: enabled && Boolean(projectId),
      queryKey: ['work', scope, 'projectItems', projectId],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkItemSummary>(
          (cursor) => items.listWorkItems({ projectId, cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useWorkTeamsQuery(q: string) {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  const term = q.trim();
  return useQuery<WorkTeamSummary[]>(
    {
      enabled,
      queryKey: ['work', scope, 'workTeams', term],
      queryFn: ({ signal }) =>
        collectWorkPages<WorkTeamSummary>(
          (cursor) => client.listWorkTeams({ q: term || undefined, cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useTeamContextsQuery(teamId: string) {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  return useQuery<TeamContextRow[]>(
    {
      enabled: enabled && Boolean(teamId),
      queryKey: ['work', scope, 'teamContexts', teamId],
      queryFn: ({ signal }) =>
        collectWorkPages<TeamContextRow>(
          (cursor) => client.listTeamContexts(teamId, { cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useRosterTeamsQuery(kind: RosterKind, contextId: string, source?: 'workOnly') {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  return useQuery<TeamRosterRow[]>(
    {
      enabled: enabled && Boolean(contextId),
      queryKey: ['work', scope, 'rosterTeams', kind, contextId, source ?? 'linked'],
      queryFn: ({ signal }) =>
        collectWorkPages<TeamRosterRow>(
          (cursor) =>
            kind === 'project'
              ? client.listProjectTeams(contextId, { source, cursor }, signal)
              : client.listProductTeams(contextId, { source, cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}

export function useContributorsQuery(kind: RosterKind, contextId: string) {
  const { enabled, scope, client } = useWorkApi();
  const queryClient = useWorkQueryClient();
  return useQuery<ContributorRow[]>(
    {
      enabled: enabled && Boolean(contextId),
      queryKey: ['work', scope, 'contributors', kind, contextId],
      queryFn: ({ signal }) =>
        collectWorkPages<ContributorRow>(
          (cursor) =>
            kind === 'project'
              ? client.listProjectContributors(contextId, { cursor }, signal)
              : client.listProductContributors(contextId, { cursor }, signal),
          signal,
        ),
    },
    queryClient,
  );
}
