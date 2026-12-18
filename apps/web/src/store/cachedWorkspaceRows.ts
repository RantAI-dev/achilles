import type { QueryClient } from '@tanstack/react-query';
import type { AssetResponse, SpaceResponse } from '../api/clients/workspace';
import { workspaceKeys } from '../api/queries/workspaceKeys';
import { canViewAgent, isAiExcludedByFolder, isInAgentKnowledgeScope } from '../lib/permissions';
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
import { getAssetContent, getSeededAssetContent } from './assetContent';

/**
 * The Workspace rows the query client already holds for this person, mapped to the prototype
 * shapes the Copilot and agent simulations read. The server listed these rows for this person,
 * so listing is the authorization: a file or Space the server did not list is simply absent.
 * Fields the server has no counterpart for default to the least revealing value (`linkAccess`
 * private); prototype content (description, folder, project links, `templateKind` and the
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
  const seeded = getSeededAssetContent(row.id);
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
    // The server has no per-file AI flag. A runtime write may add an exclusion but never clear a
    // seeded one, and no seeded entry means exclusion unknown, so excluded.
    aiExcluded: seeded ? seeded.aiExcluded === true || content?.aiExcluded === true : true,
    linkAccess: 'private',
    disableDownload: true,
    guests: [],
    description: content?.description ?? '',
    embeddedBaseId: content?.embeddedBaseId,
    backingBaseId: content?.backingBaseId,
    projectIds: content?.projectIds ? [...content.projectIds] : undefined,
    sheetCells: content?.sheetCells,
    templateKind: content?.templateKind,
  };
}

function isAssetRow(value: unknown): value is AssetResponse {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.kind === 'string' && typeof row.title === 'string';
}

function collectAssetRows(
  data: unknown,
  out: Map<string, AssetResponse>,
  suppliedAt: Map<string, number>,
  at: number
): void {
  if (isAssetRow(data)) {
    if (at >= (suppliedAt.get(data.id) ?? -1)) {
      if (data.trashedAt) out.delete(data.id);
      else out.set(data.id, data);
      suppliedAt.set(data.id, at);
    }
    return;
  }
  if (!data || typeof data !== 'object') return;
  const record = data as Record<string, unknown>;
  if (Array.isArray(record.pages)) {
    for (const page of record.pages) collectAssetRows(page, out, suppliedAt, at);
    return;
  }
  if (Array.isArray(record.data)) {
    for (const item of record.data) collectAssetRows(item, out, suppliedAt, at);
  }
}

/**
 * Every server Space and asset currently cached for this session epoch, de-duplicated by id.
 * A query whose last fetch failed keeps its old data in the cache, but that data no longer
 * proves the person may still see the row, so errored queries never supply rows. A detail
 * read refused after a list supplied the row drops that row too, unless a query supplied it
 * again after the refusal (access came back).
 */
export function readCachedWorkspaceRows(queryClient: QueryClient, epoch: number): CachedWorkspaceRows {
  const cache = queryClient.getQueryCache();

  const spaceRows = new Map<string, SpaceResponse>();
  const spaceSuppliedAt = new Map<string, number>();
  const erroredSpaceDetailAt = new Map<string, number>();
  const collectSpaces = (data: unknown, at: number) => {
    const rows = Array.isArray(data) ? data : [data];
    for (const row of rows) {
      if (row && typeof row === 'object' && typeof (row as SpaceResponse).id === 'string') {
        const space = row as SpaceResponse;
        // The newest read wins, as for assets: a later detail can lower the role or rename the Space.
        if (at >= (spaceSuppliedAt.get(space.id) ?? -1)) {
          spaceRows.set(space.id, space);
          spaceSuppliedAt.set(space.id, at);
        }
      }
    }
  };
  for (const query of cache.findAll({ queryKey: workspaceKeys.spaces(epoch) })) {
    // Space detail keys sit under the list prefix: ['workspace', epoch, 'spaces', 'detail', id].
    const key = query.queryKey;
    const detailId = key[3] === 'detail' && key.length === 5 ? String(key[4]) : null;
    if (query.state.status === 'error') {
      if (detailId) {
        erroredSpaceDetailAt.set(
          detailId,
          Math.max(erroredSpaceDetailAt.get(detailId) ?? 0, query.state.errorUpdatedAt)
        );
      }
      continue;
    }
    collectSpaces(query.state.data, query.state.dataUpdatedAt);
  }

  const assetRows = new Map<string, AssetResponse>();
  const assetSuppliedAt = new Map<string, number>();
  const erroredAssetDetailAt = new Map<string, number>();
  for (const query of cache.findAll({ queryKey: workspaceKeys.assets(epoch) })) {
    // Asset detail keys are ['workspace', epoch, 'assets', 'detail', id].
    const key = query.queryKey;
    const detailId = key[3] === 'detail' && key.length === 5 ? String(key[4]) : null;
    if (query.state.status === 'error') {
      if (detailId) {
        erroredAssetDetailAt.set(
          detailId,
          Math.max(erroredAssetDetailAt.get(detailId) ?? 0, query.state.errorUpdatedAt)
        );
      }
      continue;
    }
    collectAssetRows(query.state.data, assetRows, assetSuppliedAt, query.state.dataUpdatedAt);
  }

  const droppedAfterRefusal = (id: string, erroredAt: Map<string, number>, suppliedAt: Map<string, number>) => {
    const refusedAt = erroredAt.get(id);
    return refusedAt !== undefined && refusedAt > (suppliedAt.get(id) ?? -1);
  };
  const liveSpaceRows = [...spaceRows.values()].filter(
    (s) => !droppedAfterRefusal(s.id, erroredSpaceDetailAt, spaceSuppliedAt)
  );
  const spaces = liveSpaceRows.map(mapSpace);
  // A Space the server lists with no viewer standing gives no right to its files, whatever
  // title the Space carries: visibility and access, never the name, decide.
  const deniedSpaceIds = new Set(
    liveSpaceRows.filter((s) => s.access.role === 'none').map((s) => s.id)
  );
  const assets = [...assetRows.values()]
    .filter((row) => !droppedAfterRefusal(row.id, erroredAssetDetailAt, assetSuppliedAt))
    .filter((row) => !row.space || !deniedSpaceIds.has(row.space.id))
    .map(mapAsset);
  return { assets, spaces };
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
  // The server hides Space for non-viewers, so an unknown Space may be an excluded one: fail closed.
  if (!asset.spaceId && aiExcludedFolders.some((f) => f.excluded)) {
    return { allowed: false, reason: 'folder_excluded' };
  }
  // A runtime folder write must not take a seeded file out of a folder rule: match both folders.
  const seededFolder = getSeededAssetContent(asset.id)?.folder;
  if (
    isAiExcludedByFolder(asset, space?.name, aiExcludedFolders) ||
    (seededFolder !== undefined &&
      isAiExcludedByFolder({ ...asset, folder: seededFolder }, space?.name, aiExcludedFolders))
  ) {
    return { allowed: false, reason: 'folder_excluded' };
  }
  return { allowed: true };
}

/**
 * The Leadership executive brief, by its demo fixture id. Only this file answers an executive
 * question: the first file of any other private Space (an external pilot file, say) never does,
 * whatever its Space is named or how visible that Space is.
 */
export const EXECUTIVE_BRIEF_ASSET_ID = '74b6c39d-7e5d-5f30-a470-fd8b8fdb2448';

export function pickExecutiveBriefAsset(assets: WorkspaceAsset[]): WorkspaceAsset | undefined {
  return assets.find((a) => a.id === EXECUTIVE_BRIEF_ASSET_ID);
}

/** The archive Base for a new approval: a roadmap/ops/approval Base by title, else the first listed, else none. */
export function pickArchiveBaseId(assets: WorkspaceAsset[]): string | null {
  const bases = assets.filter((a) => a.type === 'base');
  return (bases.find((a) => /roadmap|ops|approval/i.test(a.title)) ?? bases[0])?.id ?? null;
}

/**
 * Bindings to keep on an agent update: ids already on the agent stay, and newly requested ids
 * stay only when the server listed them, so a save while Spaces are loading or failed does
 * not silently drop existing bindings.
 */
export function keepExistingOrListedIds(
  existingIds: string[],
  requestedIds: string[],
  listedIds: ReadonlySet<string>
): string[] {
  return requestedIds.filter((id) => existingIds.includes(id) || listedIds.has(id));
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
  if (!isInAgentKnowledgeScope(agent, asset)) {
    return { allowed: false, reason: 'Outside agent knowledge scope' };
  }
  return { allowed: true };
}
