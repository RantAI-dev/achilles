import type { QueryClient } from '@tanstack/react-query';
import type { AssetResponse, SpaceResponse } from '../api/clients/workspace';
import { workspaceKeys } from '../api/queries/workspaceKeys';
import { canViewAgent } from '../lib/permissions';
import type {
  AgentDefinition,
  AiExcludedFolder,
  TaskProject,
  Team,
  UserProfile,
  WorkspaceAsset,
  WorkspaceAssetType,
  WorkspaceSpace,
} from '../types/achilles';
import { getAssetContent } from './assetContent';

/**
 * The Workspace rows the query client already holds for this person, mapped to the prototype
 * shapes the Copilot and agent simulations read. The server listed these rows for this person,
 * so listing is the authorization: a file or Space the server did not list is simply absent.
 * Fields the server has no counterpart for default to the least revealing value (`linkAccess`
 * private, no `templateKind`); prototype content (description, folder, project links and the
 * per-file AI exclusion) still comes from the demo content layer when present.
 */
export interface CachedWorkspaceRows {
  assets: WorkspaceAsset[];
  spaces: WorkspaceSpace[];
}

export function mapSpace(row: SpaceResponse): WorkspaceSpace {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    visibility: row.visibility === 'private' || row.visibility === 'team' ? row.visibility : 'company',
    defaultAccess: row.defaultAccess === 'edit' ? 'edit' : 'view',
    teamId: row.teamId ?? undefined,
    managerIds: [],
    icon: 'book',
  };
}

export function mapAsset(row: AssetResponse): WorkspaceAsset {
  const content = getAssetContent(row.id);
  const spaceId = row.space?.id;
  return {
    id: row.id,
    title: row.title,
    type: row.kind as WorkspaceAssetType,
    folder: content?.folder ?? row.space?.name ?? '',
    driveSection: spaceId ? 'shared-drives' : 'my-drive',
    spaceId,
    wikiSpace: row.space?.name,
    ownerId: row.owner.id,
    updatedAt: row.updatedAt,
    starred: row.isStarred,
    // The server has no per-file AI flag, so the demo content layer is the only source; a row with no content entry is not excluded.
    aiExcluded: content?.aiExcluded === true,
    linkAccess: 'private',
    disableDownload: true,
    guests: [],
    description: content?.description ?? '',
    embeddedBaseId: content?.embeddedBaseId,
    backingBaseId: content?.backingBaseId,
    projectIds: content?.projectIds ? [...content.projectIds] : undefined,
    sheetCells: content?.sheetCells,
  };
}

function isAssetRow(value: unknown): value is AssetResponse {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.kind === 'string' && typeof row.title === 'string';
}

function collectAssetRows(data: unknown, out: Map<string, AssetResponse>): void {
  if (isAssetRow(data)) {
    if (!data.trashedAt) out.set(data.id, data);
    return;
  }
  if (!data || typeof data !== 'object') return;
  const record = data as Record<string, unknown>;
  if (Array.isArray(record.pages)) {
    for (const page of record.pages) collectAssetRows(page, out);
    return;
  }
  if (Array.isArray(record.data)) {
    for (const item of record.data) collectAssetRows(item, out);
  }
}

/**
 * Every server Space and asset currently cached for this session epoch, de-duplicated by id.
 * A query whose last fetch failed keeps its old data in the cache, but that data no longer
 * proves the person may still see the row, so errored queries are skipped entirely.
 */
export function readCachedWorkspaceRows(queryClient: QueryClient, epoch: number): CachedWorkspaceRows {
  const cache = queryClient.getQueryCache();
  const spaceRows = new Map<string, SpaceResponse>();
  for (const query of cache.findAll({ queryKey: workspaceKeys.spaces(epoch) })) {
    if (query.state.status === 'error') continue;
    const data = query.state.data;
    const rows = Array.isArray(data) ? data : [data];
    for (const row of rows) {
      if (row && typeof row === 'object' && typeof (row as SpaceResponse).id === 'string') {
        const space = row as SpaceResponse;
        if (!spaceRows.has(space.id)) spaceRows.set(space.id, space);
      }
    }
  }

  const assetRows = new Map<string, AssetResponse>();
  for (const query of cache.findAll({ queryKey: workspaceKeys.assets(epoch) })) {
    if (query.state.status === 'error') continue;
    collectAssetRows(query.state.data, assetRows);
  }

  const spaces = [...spaceRows.values()].map(mapSpace);
  // A Space the server lists with no viewer standing gives no right to its files, whatever
  // title the Space carries: visibility and access, never the name, decide.
  const deniedSpaceIds = new Set(
    [...spaceRows.values()]
      .filter((s) => s.access.role === 'none')
      .map((s) => s.id)
  );
  const assets = [...assetRows.values()]
    .filter((row) => !row.space || !deniedSpaceIds.has(row.space.id))
    .map(mapAsset);
  return { assets, spaces };
}

function matchesSegment(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(haystack);
}

/**
 * Whether a cached server row may be retrieved for this person: the row was listed for them,
 * its Space (when the row names one) is listed too, and no AI-governance folder excludes it.
 */
export function serverRetrievalCheck(
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  aiExcludedFolders: AiExcludedFolder[]
): { allowed: boolean; reason?: 'no_space_access' | 'confidential_excluded' | 'folder_excluded' } {
  const space = asset.spaceId ? spaces.find((s) => s.id === asset.spaceId) : undefined;
  if (asset.spaceId && !space) {
    return { allowed: false, reason: 'no_space_access' };
  }
  if (asset.aiExcluded) {
    return { allowed: false, reason: 'confidential_excluded' };
  }
  const folderLower = asset.folder.trim().toLowerCase();
  const wikiLower = asset.wikiSpace?.trim().toLowerCase() ?? '';
  const spaceLower = space?.name.trim().toLowerCase() ?? '';
  const excluded = aiExcludedFolders.some((f) => {
    if (!f.excluded) return false;
    const fname = f.name.trim().toLowerCase();
    const fdept = f.department.trim().toLowerCase();
    if (fname && folderLower === fname) return true;
    if (fdept && folderLower === fdept) return true;
    if (wikiLower && fname && fname === wikiLower) return true;
    if (spaceLower) {
      if (fname && fname === spaceLower) return true;
      if (fdept && matchesSegment(spaceLower, fdept)) return true;
    }
    return false;
  });
  if (excluded) return { allowed: false, reason: 'folder_excluded' };
  return { allowed: true };
}

/** The agent gate over cached server rows: viewable agent, retrievable listed file, inside the bound scope. */
export function canAgentRetrieveServerAsset(
  agent: AgentDefinition,
  invokingUser: UserProfile,
  asset: WorkspaceAsset,
  spaces: WorkspaceSpace[],
  teams: Team[],
  projects: TaskProject[],
  aiExcludedFolders: AiExcludedFolder[]
): { allowed: boolean; reason?: string } {
  if (!canViewAgent(invokingUser, agent, teams, projects)) {
    return { allowed: false, reason: 'Agent not accessible to current user' };
  }
  const gate = serverRetrievalCheck(asset, spaces, aiExcludedFolders);
  if (!gate.allowed) {
    return {
      allowed: false,
      reason:
        gate.reason === 'confidential_excluded'
          ? 'Excluded: confidential file'
          : gate.reason === 'folder_excluded'
            ? 'Excluded by AI Governance folder policy'
            : 'No access to source file',
    };
  }
  const inBoundSpaces = Boolean(asset.spaceId && agent.knowledgeSpaceIds.includes(asset.spaceId));
  const inBoundProjects = Boolean(
    asset.projectIds?.some((pid) => agent.knowledgeProjectIds.includes(pid))
  );
  const inBoundAssets = agent.knowledgeAssetIds.includes(asset.id);
  const hasExplicitBindings =
    agent.knowledgeSpaceIds.length > 0 ||
    agent.knowledgeProjectIds.length > 0 ||
    agent.knowledgeAssetIds.length > 0;
  const inPersonalDefault =
    agent.visibility === 'personal' &&
    !hasExplicitBindings &&
    asset.ownerId === agent.ownerId &&
    asset.driveSection === 'my-drive';
  if (!inBoundSpaces && !inBoundProjects && !inBoundAssets && !inPersonalDefault) {
    return { allowed: false, reason: 'Outside agent knowledge scope' };
  }
  return { allowed: true };
}
