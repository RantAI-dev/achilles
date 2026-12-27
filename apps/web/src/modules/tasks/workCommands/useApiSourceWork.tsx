import { useCallback, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccess } from '../../../api/AccessProvider';
import { formatMutationError, isApiError } from '../../../api/errors';
import { createWorkContextsClient, type WorkProject } from '../../../api/clients/work/contexts';
import { createWorkItemsClient } from '../../../api/clients/work/items';
import { createWorkResourcesClient } from '../../../api/clients/work/resources';
import type { Transport } from '../../../api/http';
import { useDirectory } from '../../../api/queries/useContacts';
import { useFeatureTransport } from '../../../api/RuntimeProvider';
import { randomUuid } from '../../../lib/randomUuid';
import { isIsoDate } from '../../../lib/taskDates';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskPriority } from '../../../types/achilles';
import { useIdempotencyKey } from '../serverWork/items/api';
import { useServerNavigation, useWorkQueryClient } from '../serverWork/navigation';
import { collectWorkPages } from '../serverWork/pages';
import {
  backlinkQueryForSource,
  backlinkRowsFromApi,
  captureInputForSource,
  linkCandidatesFromApi,
  normalizeResourceRef,
  projectOptionsFromApi,
} from './sourceApi';
import type {
  SourceCreateResult,
  WorkAssigneeOption,
  WorkBacklinkRow,
  WorkLinkCandidate,
  WorkSource,
  WorkTaskDraft,
} from './types';

export interface ApiSourceWorkOptions {
  enabled: boolean;
  source: WorkSource;
  createOpen: boolean;
  linkOpen: boolean;
  /** Preloaded backlinks from a room-level query so dialogs do not re-fetch per part. */
  sharedLinks?: WorkBacklinkRow[];
  defaultTitle?: string;
  defaultProjectId?: string | null;
  defaultAssigneeId?: string | null;
  defaultDueDate?: string | null;
  defaultPriority?: TaskPriority;
}

export interface ApiResourcePartScope {
  sourceModule: string;
  resourceType: string;
  resourceId: string;
  partType: string;
}

export interface SourceLinkResult {
  ok: boolean;
  existing?: boolean;
  error?: string;
}

function clientsFor(transport: Transport) {
  return {
    resources: createWorkResourcesClient(transport),
    items: createWorkItemsClient(transport),
    contexts: createWorkContextsClient(transport),
  };
}

function useApiBacklinks(source: WorkSource | null, enabled: boolean) {
  const transport = useFeatureTransport('tasks');
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const clients = useMemo(() => clientsFor(transport), [transport]);
  const linksKey = ['work', scope, 'source-backlinks', source?.key ?? ''] as const;
  const query = useQuery(
    {
      queryKey: linksKey,
      queryFn: ({ signal }) =>
        collectWorkPages(
          (cursor) =>
            clients.resources.reverseResourceLinks(
              { ...backlinkQueryForSource(source!.ref), cursor },
              signal,
            ),
          signal,
        ),
      enabled: enabled && Boolean(source),
      retry: false,
    },
    queryClient,
  );
  const rows = useMemo<WorkBacklinkRow[]>(
    () => (query.isError ? [] : backlinkRowsFromApi(query.data ?? [])),
    [query.data, query.isError],
  );
  return { query, rows, clients, queryClient, scope, linksKey };
}

const EMPTY_BACKLINKS: WorkBacklinkRow[] = [];

/**
 * Loads every (part, item) backlink of one whole resource (e.g. a Chat room) in one paged query
 * and indexes them by `partId` so individual message rows never issue per-message requests.
 */
export function useApiResourcePartBacklinks(
  resource: ApiResourcePartScope | null,
  enabled: boolean,
) {
  const transport = useFeatureTransport('tasks');
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const clients = useMemo(() => clientsFor(transport), [transport]);
  const queryKey = [
    'work',
    scope,
    'room-backlinks',
    resource?.sourceModule ?? '',
    resource?.resourceType ?? '',
    resource?.resourceId ?? '',
  ] as const;
  const query = useQuery(
    {
      queryKey,
      queryFn: ({ signal }) =>
        collectWorkPages(
          (cursor) =>
            clients.resources.reverseResourceLinks(
              {
                sourceModule: resource!.sourceModule,
                resourceType: resource!.resourceType,
                resourceId: resource!.resourceId,
                includeParts: true,
                limit: 100,
                cursor,
              },
              signal,
            ),
          signal,
        ),
      enabled: enabled && Boolean(resource),
      retry: false,
    },
    queryClient,
  );
  const { byPart, byLinkId } = useMemo(() => {
    const partMap = new Map<string, WorkBacklinkRow[]>();
    const linkMap = new Map<string, WorkBacklinkRow>();
    if (!query.isError && resource) {
      for (const raw of query.data ?? []) {
        if (raw.partType !== resource.partType || !raw.partId) continue;
        const [mapped] = backlinkRowsFromApi([raw]);
        if (!mapped) continue;
        const bucket = partMap.get(raw.partId);
        if (bucket) bucket.push(mapped);
        else partMap.set(raw.partId, [mapped]);
        if (mapped.linkId) linkMap.set(mapped.linkId, mapped);
      }
    }
    return { byPart: partMap, byLinkId: linkMap };
  }, [query.data, query.isError, resource?.partType]);

  const rowsForPart = useCallback(
    (partId: string): WorkBacklinkRow[] => byPart.get(partId) ?? EMPTY_BACKLINKS,
    [byPart],
  );

  const unlink = useCallback(
    async (linkId: string): Promise<string | null> => {
      const row = byLinkId.get(linkId);
      if (!row || row.relation !== 'reference' || !row.canUnlink) {
        return 'Only references you are authorized to remove can be unlinked.';
      }
      try {
        const detail = await clients.items.getWorkItem(row.item.id);
        await clients.resources.unlinkItemResourceLink(row.item.id, linkId, detail.version);
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        return null;
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
        }
        return formatMutationError(caught);
      }
    },
    [byLinkId, clients, queryClient],
  );

  return { rowsForPart, unlink };
}

export function useApiSourceBacklinks(source: WorkSource | null, enabled: boolean) {
  const { rows, clients, queryClient } = useApiBacklinks(source, enabled);
  const unlink = useCallback(
    async (linkId: string): Promise<string | null> => {
      const row = rows.find((entry) => entry.linkId === linkId);
      if (!row || row.relation !== 'reference' || !row.canUnlink) {
        return 'Only references you are authorized to remove can be unlinked.';
      }
      try {
        const detail = await clients.items.getWorkItem(row.item.id);
        await clients.resources.unlinkItemResourceLink(row.item.id, linkId, detail.version);
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        return null;
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
        }
        return formatMutationError(caught);
      }
    },
    [clients, queryClient, rows],
  );
  return { rows, unlink };
}

export function useApiSourceWork(options: ApiSourceWorkOptions) {
  const app = useAchilles();
  const access = useAccess();
  const { source, enabled } = options;
  const { scope } = useServerNavigation();
  const queryClient = useWorkQueryClient();
  const transport = useFeatureTransport('tasks');
  const clients = useMemo(() => clientsFor(transport), [transport]);
  const captureKeys = useIdempotencyKey();
  const linkKeys = useIdempotencyKey();
  const captureRef = useRef<{ sourceKey: string; id: string } | null>(null);
  const captureIdFor = useCallback(
    (sourceKey: string) => {
      if (captureRef.current?.sourceKey === sourceKey) return captureRef.current.id;
      const id = randomUuid();
      captureRef.current = { sourceKey, id };
      return id;
    },
    [],
  );

  const linksQuery = useApiBacklinks(source, enabled && options.sharedLinks === undefined);
  const links = options.sharedLinks ?? linksQuery.rows;
  const contactsApi = access.route('contacts') === 'api';
  const projectsKey = ['work', scope, 'source-options', 'projects'] as const;
  const readProjects = useCallback(
    (signal?: AbortSignal) =>
      collectWorkPages(
        (cursor) => clients.contexts.listProjects({ limit: 100, cursor }, signal),
        signal,
      ),
    [clients],
  );
  const projectsQuery = useQuery(
    {
      queryKey: projectsKey,
      queryFn: ({ signal }) => readProjects(signal),
      enabled: enabled && (options.createOpen || options.linkOpen),
      retry: false,
    },
    queryClient,
  );
  const directoryQuery = useDirectory({
    enabled: enabled && options.createOpen && contactsApi,
  });
  const projects = useMemo(
    () => projectOptionsFromApi(projectsQuery.data ?? []),
    [projectsQuery.data],
  );
  const people = useMemo<WorkAssigneeOption[]>(() => {
    const byId = new Map<string, WorkAssigneeOption>();
    if (contactsApi) {
      for (const entry of directoryQuery.data ?? []) {
        byId.set(entry.id, { id: entry.id, name: entry.displayName });
      }
    }
    if (!byId.has(app.currentUser.id)) {
      byId.set(app.currentUser.id, { id: app.currentUser.id, name: app.currentUser.name });
    }
    if (options.defaultAssigneeId && !byId.has(options.defaultAssigneeId)) {
      byId.set(options.defaultAssigneeId, {
        id: options.defaultAssigneeId,
        name: 'Selected teammate',
      });
    }
    return [...byId.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
  }, [app.currentUser, contactsApi, directoryQuery.data, options.defaultAssigneeId]);

  const optionsLoading =
    enabled &&
    options.createOpen &&
    (projectsQuery.isPending || (contactsApi && directoryQuery.isPending));
  const optionsErrorValue =
    projectsQuery.error ?? (contactsApi ? directoryQuery.error : null);
  const optionsError = optionsErrorValue ? formatMutationError(optionsErrorValue) : null;
  const retryOptions = useCallback(() => {
    void projectsQuery.refetch();
    if (contactsApi) void directoryQuery.refetch();
  }, [contactsApi, directoryQuery, projectsQuery]);

  const candidatesKey = ['work', scope, 'source-options', 'link-candidates'] as const;
  const readCandidates = useCallback(
    (signal?: AbortSignal) =>
      collectWorkPages(
        (cursor) => clients.items.listWorkItems({ limit: 100, cursor }, signal),
        signal,
      ),
    [clients],
  );
  const candidatesQuery = useQuery(
    {
      queryKey: candidatesKey,
      queryFn: ({ signal }) => readCandidates(signal),
      enabled: enabled && options.linkOpen,
      retry: false,
    },
    queryClient,
  );
  const linkedIds = useMemo(
    () => new Set(links.map((row) => row.item.id)),
    [links],
  );
  const candidates = useMemo<WorkLinkCandidate[]>(
    () => linkCandidatesFromApi(candidatesQuery.data ?? [], projects, linkedIds),
    [candidatesQuery.data, linkedIds, projects],
  );
  const candidatesLoading =
    enabled &&
    options.linkOpen &&
    (candidatesQuery.isPending || (projectsQuery.isPending && Boolean(candidatesQuery.data)));
  const candidatesError = candidatesQuery.error
    ? formatMutationError(candidatesQuery.error)
    : null;
  const retryCandidates = useCallback(() => {
    void candidatesQuery.refetch();
    void projectsQuery.refetch();
  }, [candidatesQuery, projectsQuery]);

  const loadProjects = useCallback(async (): Promise<WorkProject[]> => {
    if (projectsQuery.data) return projectsQuery.data;
    return queryClient.fetchQuery({
      queryKey: projectsKey,
      queryFn: ({ signal }) => readProjects(signal),
      retry: false,
    });
  }, [projectsKey, projectsQuery.data, queryClient, readProjects]);

  const draftFrom = useCallback(
    (
      overrides: Partial<WorkTaskDraft> | undefined,
      projectRows: readonly WorkProject[],
    ): WorkTaskDraft => {
      const rawProject =
        overrides && 'projectId' in overrides
          ? overrides.projectId ?? null
          : options.defaultProjectId ?? null;
      const visible = rawProject && projectRows.some((row) => row.id === rawProject && row.state !== 'archived');
      const rawAssignee =
        overrides && 'assigneeId' in overrides
          ? overrides.assigneeId ?? null
          : options.defaultAssigneeId !== undefined
            ? options.defaultAssigneeId
            : app.currentUser.id;
      const assigneeId =
        rawAssignee === null
          ? null
          : people.some((person) => person.id === rawAssignee)
            ? rawAssignee
            : people.some((person) => person.id === app.currentUser.id)
              ? app.currentUser.id
              : people[0]?.id ?? app.currentUser.id;
      const rawDue =
        overrides && 'dueDate' in overrides
          ? overrides.dueDate ?? null
          : options.defaultDueDate ?? null;
      return {
        title: (overrides?.title ?? options.defaultTitle ?? '').slice(0, 160),
        projectId: visible ? rawProject! : null,
        assigneeId,
        dueDate: rawDue && isIsoDate(rawDue) ? rawDue : null,
        priority: overrides?.priority ?? options.defaultPriority ?? 'medium',
      };
    },
    [app.currentUser, options.defaultAssigneeId, options.defaultDueDate, options.defaultPriority, options.defaultProjectId, options.defaultTitle, people],
  );

  const initialDraft = useMemo<WorkTaskDraft>(
    () => ({
      title: (options.defaultTitle ?? '').slice(0, 160),
      projectId: options.defaultProjectId ?? null,
      assigneeId:
        options.defaultAssigneeId !== undefined
          ? options.defaultAssigneeId
          : app.currentUser.id,
      dueDate:
        options.defaultDueDate && isIsoDate(options.defaultDueDate)
          ? options.defaultDueDate
          : null,
      priority: options.defaultPriority ?? 'medium',
    }),
    [app.currentUser.id, options.defaultAssigneeId, options.defaultDueDate, options.defaultPriority, options.defaultProjectId, options.defaultTitle],
  );

  const createWork = useCallback(
    async (draft: WorkTaskDraft): Promise<SourceCreateResult> => {
      if (!enabled) {
        return {
          ok: false,
          error: 'Creating work from this source is not available on this server yet.',
        };
      }
      const origin = links.find((row) => row.relation === 'origin');
      if (origin) {
        return { ok: true, itemId: origin.item.id, existing: true };
      }
      const body = captureInputForSource(captureIdFor(source.key), source, draft);
      const key = captureKeys.keyFor(body);
      try {
        const result = await clients.resources.createCapture(body, key);
        captureKeys.reset();
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        return { ok: true, itemId: result.targetId };
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
        }
        return { ok: false, error: formatMutationError(caught) };
      }
    },
    [captureIdFor, captureKeys, clients, enabled, links, queryClient, source],
  );

  const createDirect = useCallback(
    async (overrides?: Partial<WorkTaskDraft>): Promise<SourceCreateResult> => {
      if (!enabled) {
        return {
          ok: false,
          error: 'Creating work from this source is not available on this server yet.',
        };
      }
      let projectRows: WorkProject[] = projectsQuery.data ?? [];
      const wantsProject =
        Boolean(options.defaultProjectId) ||
        Boolean(overrides && 'projectId' in overrides && overrides.projectId);
      if (wantsProject && projectRows.length === 0) {
        try {
          projectRows = await loadProjects();
        } catch (caught) {
          return { ok: false, error: formatMutationError(caught) };
        }
      }
      return createWork(draftFrom(overrides, projectRows));
    },
    [createWork, draftFrom, enabled, loadProjects, options.defaultProjectId, projectsQuery.data],
  );

  const linkExisting = useCallback(
    async (itemId: string): Promise<SourceLinkResult> => {
      if (!enabled) {
        return {
          ok: false,
          error: 'Linking work from this source is not available on this server yet.',
        };
      }
      try {
        const detail = await clients.items.getWorkItem(itemId);
        if (detail.isArchived || !detail.capabilities.canEdit) {
          return { ok: false, error: 'That work item is unavailable or read-only.' };
        }
        const body = {
          expectedVersion: detail.version,
          source: normalizeResourceRef(source.ref),
        };
        const key = linkKeys.keyFor(body);
        await clients.resources.attachItemResourceLink(itemId, body, key);
        linkKeys.reset();
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        return { ok: true };
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          return {
            ok: false,
            error: `${formatMutationError(caught)} Latest values were loaded; review and try again.`,
          };
        }
        return { ok: false, error: formatMutationError(caught) };
      }
    },
    [clients, enabled, linkKeys, queryClient, source],
  );

  const unlink = useCallback(
    async (linkId: string): Promise<string | null> => {
      const row = links.find((entry) => entry.linkId === linkId);
      if (!row || row.relation !== 'reference' || !row.canUnlink) {
        return 'Only references you are authorized to remove can be unlinked.';
      }
      try {
        const detail = await clients.items.getWorkItem(row.item.id);
        await clients.resources.unlinkItemResourceLink(row.item.id, linkId, detail.version);
        await queryClient.invalidateQueries({ queryKey: ['work'] });
        return null;
      } catch (caught) {
        if (isApiError(caught, 'conflict')) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          return `${formatMutationError(caught)} Latest values were loaded; try again.`;
        }
        return formatMutationError(caught);
      }
    },
    [clients, links, queryClient],
  );

  return {
    links,
    projectOptions: projects,
    peopleOptions: people,
    linkCandidates: candidates,
    initialDraft,
    optionsLoading,
    optionsError,
    retryOptions,
    candidatesLoading,
    candidatesError,
    retryCandidates,
    createWork,
    createDirect,
    linkExisting,
    unlink,
  };
}
