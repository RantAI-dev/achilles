import type { QueryClient } from '@tanstack/react-query';
import type { WorkItemsClient, WorkItemSummary } from '../../../../api/clients/work/items';
import type {
  WorkContextsClient,
  WorkProduct,
  WorkProject,
  WorkTeamSummary,
} from '../../../../api/clients/work/contexts';
import { listDirectory, type DirectoryEntryResponse } from '../../../../api/clients/contacts';
import type { Transport } from '../../../../api/http';
import type {
  CopilotActor,
  CopilotRefFailures,
  CopilotRefs,
} from './types';
import { collectWorkPages } from '../pages';
import { NAME_UNAVAILABLE } from '../unknownName';

export interface CopilotClients {
  transport: Transport;
  items: WorkItemsClient;
  contexts: WorkContextsClient;
}

export function copilotKey(
  scopeKey: string,
  part: 'projects' | 'products' | 'teams' | 'directory' | 'items',
) {
  return ['work', scopeKey, 'copilot', part] as const;
}

export function fetchProjects(
  contexts: WorkContextsClient,
  signal?: AbortSignal,
): Promise<WorkProject[]> {
  return collectWorkPages(
    (cursor) => contexts.listProjects({ limit: 100, cursor }, signal),
    signal,
  );
}

export function fetchProducts(
  contexts: WorkContextsClient,
  signal?: AbortSignal,
): Promise<WorkProduct[]> {
  return collectWorkPages(
    (cursor) => contexts.listProducts({ limit: 100, cursor }, signal),
    signal,
  );
}

export function fetchTeams(
  contexts: WorkContextsClient,
  signal?: AbortSignal,
): Promise<WorkTeamSummary[]> {
  return collectWorkPages(
    (cursor) => contexts.listWorkTeams({ limit: 100, cursor }, signal),
    signal,
  );
}

export function fetchDirectory(
  transport: Transport,
  signal?: AbortSignal,
): Promise<DirectoryEntryResponse[]> {
  return listDirectory(transport, signal);
}

export function fetchItems(
  items: WorkItemsClient,
  signal?: AbortSignal,
): Promise<WorkItemSummary[]> {
  return collectWorkPages(
    (cursor) => items.listWorkItems({ limit: 100, archive: 'exclude', cursor }, signal),
    signal,
  );
}

export interface LoadedRefs {
  refs: CopilotRefs;
  failures: CopilotRefFailures;
}

async function ensurePart<T>(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  queryFn: (signal?: AbortSignal) => Promise<T>,
): Promise<{ data?: T; failed: boolean }> {
  try {
    const data = await queryClient.ensureQueryData<T>({
      queryKey,
      queryFn: ({ signal }) => queryFn(signal),
      staleTime: 30_000,
      retry: false,
    });
    return { data, failed: false };
  } catch {
    return { failed: true };
  }
}

export function ensureProjects(
  queryClient: QueryClient,
  clients: CopilotClients,
  scopeKey: string,
): Promise<{ data?: WorkProject[]; failed: boolean }> {
  return ensurePart(queryClient, copilotKey(scopeKey, 'projects'), (signal) =>
    fetchProjects(clients.contexts, signal),
  );
}

export function ensureProducts(
  queryClient: QueryClient,
  clients: CopilotClients,
  scopeKey: string,
): Promise<{ data?: WorkProduct[]; failed: boolean }> {
  return ensurePart(queryClient, copilotKey(scopeKey, 'products'), (signal) =>
    fetchProducts(clients.contexts, signal),
  );
}

export function ensureTeams(
  queryClient: QueryClient,
  clients: CopilotClients,
  scopeKey: string,
): Promise<{ data?: WorkTeamSummary[]; failed: boolean }> {
  return ensurePart(queryClient, copilotKey(scopeKey, 'teams'), (signal) =>
    fetchTeams(clients.contexts, signal),
  );
}

export async function loadCopilotRefs(
  queryClient: QueryClient,
  clients: CopilotClients,
  scopeKey: string,
): Promise<LoadedRefs> {
  const [projects, products, teams, directory, items] = await Promise.all([
    ensureProjects(queryClient, clients, scopeKey),
    ensureProducts(queryClient, clients, scopeKey),
    ensureTeams(queryClient, clients, scopeKey),
    ensurePart(queryClient, copilotKey(scopeKey, 'directory'), (signal) =>
      fetchDirectory(clients.transport, signal),
    ),
    ensurePart(queryClient, copilotKey(scopeKey, 'items'), (signal) =>
      fetchItems(clients.items, signal),
    ),
  ]);
  return {
    refs: {
      projects: projects.data ?? [],
      products: products.data ?? [],
      teams: teams.data ?? [],
      directory: directory.data ?? [],
      items: items.data ?? [],
    },
    failures: {
      projects: projects.failed,
      products: products.failed,
      teams: teams.failed,
      directory: directory.failed,
      items: items.failed,
    },
  };
}

export interface PersonOption {
  id: string;
  name: string;
  email: string;
}

/** Assignee choices come from the server directory plus the signed-in actor, never demo fixtures. */
export function personOptions(
  directory: readonly DirectoryEntryResponse[],
  actor: CopilotActor,
): PersonOption[] {
  const rows: PersonOption[] = [];
  const seen = new Set<string>();
  for (const entry of directory) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    rows.push({ id: entry.id, name: entry.displayName, email: entry.email });
  }
  if (!seen.has(actor.id)) {
    rows.unshift({ id: actor.id, name: actor.name, email: actor.email ?? '' });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export function personName(
  directory: readonly DirectoryEntryResponse[],
  actor: CopilotActor,
  id: string | null | undefined,
): string {
  if (!id) return 'Unassigned';
  if (id === actor.id) return actor.name;
  return directory.find((entry) => entry.id === id)?.displayName ?? NAME_UNAVAILABLE;
}

export function projectName(
  projects: readonly WorkProject[],
  id: string | null | undefined,
): string {
  if (!id) return 'No project';
  return projects.find((project) => project.id === id)?.name ?? 'Unknown project';
}

export function projectScopeNote(
  projects: readonly WorkProject[],
  projectId: string | null,
  assigneeName: string,
  actorName: string,
): string {
  const assigneePart =
    assigneeName && assigneeName !== actorName ? ` Assigned to ${assigneeName}.` : '';
  if (!projectId) {
    return `Personal work · visible to the assignee, reporter and admins.${assigneePart}`;
  }
  const project = projects.find((row) => row.id === projectId);
  if (!project) return `Project work · project members can see it.${assigneePart}`;
  const visibility =
    project.visibility === 'private'
      ? 'Private project · only the lead and explicit members can see it.'
      : project.visibility === 'team'
        ? 'Team project · lead, members and the owner team can see it.'
        : 'Company project · internal organization members can see it.';
  return `${project.name} · ${visibility}${assigneePart}`;
}
