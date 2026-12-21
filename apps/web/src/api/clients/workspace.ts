import type { Transport } from '../http';
import type { components } from '../schema.gen';
import { fetchAllPages } from './pages';

export type SpaceResponse = components['schemas']['SpaceResponse'];
export type SpaceAccessResponse = components['schemas']['SpaceAccessResponse'];
export type SpaceMemberResponse = components['schemas']['SpaceMemberResponse'];
export type CreateSpaceRequest = components['schemas']['CreateSpaceRequest'];
export type PatchSpaceRequest = components['schemas']['PatchSpaceRequest'];
export type SetSpaceMemberRequest = components['schemas']['SetSpaceMemberRequest'];
export type WorkspaceSettingsResponse = components['schemas']['WorkspaceSettingsResponse'];
export type PatchWorkspaceSettingsRequest = components['schemas']['PatchWorkspaceSettingsRequest'];
export type AssetResponse = components['schemas']['AssetResponse'];
export type AssetAccessResponse = components['schemas']['AssetAccessResponse'];
export type AssetPageResponse = components['schemas']['AssetPageResponse'];
export type CreateAssetRequest = components['schemas']['CreateAssetRequest'];
export type PatchAssetRequest = components['schemas']['PatchAssetRequest'];
export type UpdateAiExclusionRequest = components['schemas']['UpdateAiExclusionRequest'];
export type DuplicateAssetRequest = components['schemas']['DuplicateAssetRequest'];
export type MoveAssetRequest = components['schemas']['MoveAssetRequest'];
export type AssetGrantResponse = components['schemas']['AssetGrantResponse'];
export type GrantSubjectResponse = components['schemas']['GrantSubjectResponse'];
export type AssetGrantPageResponse = components['schemas']['AssetGrantPageResponse'];
export type CreateGrantRequest = components['schemas']['CreateGrantRequest'];
export type PatchGrantRequest = components['schemas']['PatchGrantRequest'];
export type ShareLinkResponse = components['schemas']['ShareLinkResponse'];
export type CreatedShareLinkResponse = components['schemas']['CreatedShareLinkResponse'];
export type ShareLinkPageResponse = components['schemas']['ShareLinkPageResponse'];
export type CreateShareLinkRequest = components['schemas']['CreateShareLinkRequest'];
export type PatchShareLinkRequest = components['schemas']['PatchShareLinkRequest'];
export type OpenShareLinkRequest = components['schemas']['OpenShareLinkRequest'];
export type OpenedShareLinkResponse = components['schemas']['OpenedShareLinkResponse'];
export type RemainingDirectGrantResponse = components['schemas']['RemainingDirectGrantResponse'];
export type RemainingDirectGrantPageResponse = components['schemas']['RemainingDirectGrantPageResponse'];
export type RemoveAllRemainingGrantsResponse = components['schemas']['RemoveAllRemainingGrantsResponse'];
export type SpaceRecoveryResponse = components['schemas']['SpaceRecoveryResponse'];
export type EmptyTrashResponse = components['schemas']['EmptyTrashResponse'];
export type WorkspaceStorageResponse = components['schemas']['WorkspaceStorageResponse'];

export type AssetView = 'my_drive' | 'shared_with_me' | 'starred' | 'space' | 'trash';

/** The filters and sort of one asset list. Its cursor is only valid for the same query. */
export interface AssetListQuery {
  view: AssetView;
  spaceId?: string;
  q?: string;
  kind?: string[];
  ownerId?: string;
  /** `updatedAt`, `title`, `owner`, `kind` or `space`, with a leading `-` for descending. */
  sort?: string;
}

const SPACES = '/v1/workspace/spaces';
const SETTINGS = '/v1/workspace/settings';
const ASSETS = '/v1/workspace/assets';

// The server caps a list page at 100 rows; asking for more only gets the same cap back.
const LIST_PAGE_SIZE = 100;

function spacePath(spaceId: string): string {
  return `${SPACES}/${encodeURIComponent(spaceId)}`;
}

function assetPath(assetId: string): string {
  return `${ASSETS}/${encodeURIComponent(assetId)}`;
}

export function listSpaces(t: Transport, signal?: AbortSignal): Promise<SpaceResponse[]> {
  return fetchAllPages<SpaceResponse>(t, SPACES, LIST_PAGE_SIZE, signal);
}

export function getSpace(t: Transport, spaceId: string, signal?: AbortSignal): Promise<SpaceResponse> {
  return t.request<SpaceResponse>({ method: 'GET', path: spacePath(spaceId), signal });
}

export function createSpace(t: Transport, body: CreateSpaceRequest): Promise<SpaceResponse> {
  return t.request<SpaceResponse>({ method: 'POST', path: SPACES, body });
}

export function updateSpace(t: Transport, spaceId: string, body: PatchSpaceRequest): Promise<SpaceResponse> {
  return t.request<SpaceResponse>({ method: 'PATCH', path: spacePath(spaceId), body });
}

export function deleteSpace(t: Transport, spaceId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: spacePath(spaceId) });
}

export function listSpaceRecovery(t: Transport, signal?: AbortSignal): Promise<SpaceRecoveryResponse[]> {
  return fetchAllPages<SpaceRecoveryResponse>(t, `${SPACES}/recovery`, LIST_PAGE_SIZE, signal);
}

export function recoverSpace(t: Transport, spaceId: string): Promise<SpaceResponse> {
  return t.request<SpaceResponse>({ method: 'POST', path: `${spacePath(spaceId)}/recover` });
}

export function listSpaceMembers(t: Transport, spaceId: string, signal?: AbortSignal): Promise<SpaceMemberResponse[]> {
  return fetchAllPages<SpaceMemberResponse>(t, `${spacePath(spaceId)}/members`, LIST_PAGE_SIZE, signal);
}

export function setSpaceMember(
  t: Transport,
  spaceId: string,
  userId: string,
  body: SetSpaceMemberRequest,
): Promise<SpaceMemberResponse> {
  return t.request<SpaceMemberResponse>({
    method: 'PUT',
    path: `${spacePath(spaceId)}/members/${encodeURIComponent(userId)}`,
    body,
  });
}

export function removeSpaceMember(t: Transport, spaceId: string, userId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: `${spacePath(spaceId)}/members/${encodeURIComponent(userId)}` });
}

function remainingDirectGrantsPath(spaceId: string, userId: string): string {
  return `${spacePath(spaceId)}/members/${encodeURIComponent(userId)}/remaining-direct-grants`;
}

/** The query string of one remaining-direct-grants page: the page size and the cursor. */
export function remainingDirectGrantsListPath(
  spaceId: string,
  userId: string,
  limit: number,
  cursor: string | null,
): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor !== null) params.set('cursor', cursor);
  return `${remainingDirectGrantsPath(spaceId, userId)}?${params.toString()}`;
}

export function listRemainingDirectGrantsPage(
  t: Transport,
  spaceId: string,
  userId: string,
  cursor: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<RemainingDirectGrantPageResponse> {
  return t.request<RemainingDirectGrantPageResponse>({
    method: 'GET',
    path: remainingDirectGrantsListPath(spaceId, userId, limit, cursor),
    signal,
  });
}

/** One bounded remove-all call; pass the previous `nextCursor` to continue. */
export function removeAllRemainingDirectGrants(
  t: Transport,
  spaceId: string,
  userId: string,
  cursor?: string | null,
): Promise<RemoveAllRemainingGrantsResponse> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return t.request<RemoveAllRemainingGrantsResponse>({
    method: 'POST',
    path: `${remainingDirectGrantsPath(spaceId, userId)}/remove-all${query}`,
  });
}

export function getWorkspaceSettings(t: Transport, signal?: AbortSignal): Promise<WorkspaceSettingsResponse> {
  return t.request<WorkspaceSettingsResponse>({ method: 'GET', path: SETTINGS, signal });
}

export function updateWorkspaceSettings(
  t: Transport,
  body: PatchWorkspaceSettingsRequest,
): Promise<WorkspaceSettingsResponse> {
  return t.request<WorkspaceSettingsResponse>({ method: 'PATCH', path: SETTINGS, body });
}

/** The query string of one asset list page: the filters, the sort, the page size and the cursor. */
export function assetListPath(query: AssetListQuery, limit: number, cursor: string | null): string {
  const params = new URLSearchParams({ view: query.view, limit: String(limit) });
  if (query.spaceId) params.set('spaceId', query.spaceId);
  if (query.q) params.set('q', query.q);
  if (query.kind && query.kind.length > 0) params.set('kind', query.kind.join(','));
  if (query.ownerId) params.set('ownerId', query.ownerId);
  if (query.sort) params.set('sort', query.sort);
  if (cursor !== null) params.set('cursor', cursor);
  return `${ASSETS}?${params.toString()}`;
}

export function listAssetsPage(
  t: Transport,
  query: AssetListQuery,
  cursor: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<AssetPageResponse> {
  return t.request<AssetPageResponse>({ method: 'GET', path: assetListPath(query, limit, cursor), signal });
}

export function getAsset(t: Transport, assetId: string, signal?: AbortSignal): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'GET', path: assetPath(assetId), signal });
}

export function createAsset(t: Transport, body: CreateAssetRequest): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'POST', path: ASSETS, body });
}

export function renameAsset(t: Transport, assetId: string, body: PatchAssetRequest): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'PATCH', path: assetPath(assetId), body });
}

export function updateAssetAiExclusion(
  t: Transport,
  assetId: string,
  body: UpdateAiExclusionRequest,
): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'PATCH', path: `${assetPath(assetId)}/ai-exclusion`, body });
}

export function duplicateAsset(t: Transport, assetId: string, body: DuplicateAssetRequest): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'POST', path: `${assetPath(assetId)}/duplicate`, body });
}

export function moveAsset(t: Transport, assetId: string, body: MoveAssetRequest): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'POST', path: `${assetPath(assetId)}/move`, body });
}

export function starAsset(t: Transport, assetId: string): Promise<void> {
  return t.request<void>({ method: 'PUT', path: `${assetPath(assetId)}/star` });
}

export function unstarAsset(t: Transport, assetId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: `${assetPath(assetId)}/star` });
}

export function trashAsset(t: Transport, assetId: string): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'POST', path: `${assetPath(assetId)}/trash` });
}

export function restoreAsset(t: Transport, assetId: string): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'POST', path: `${assetPath(assetId)}/restore` });
}

/** Permanently deletes one trashed asset. */
export function purgeAsset(t: Transport, assetId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: assetPath(assetId) });
}

/** Permanently deletes the caller's trashed assets, at most 500 per call. */
/** One Empty Trash call; pass the previous `nextCursor` to continue after the rows it examined. */
export function emptyTrash(t: Transport, cursor?: string | null): Promise<EmptyTrashResponse> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return t.request<EmptyTrashResponse>({ method: 'POST', path: `/v1/workspace/trash/empty${query}` });
}

/** The org's storage figures behind the quota bar. Guests are refused by the server. */
export function getWorkspaceStorage(t: Transport, signal?: AbortSignal): Promise<WorkspaceStorageResponse> {
  return t.request<WorkspaceStorageResponse>({ method: 'GET', path: '/v1/workspace/storage', signal });
}

function grantsPath(assetId: string): string {
  return `${assetPath(assetId)}/grants`;
}

function grantPath(assetId: string, grantId: string): string {
  return `${grantsPath(assetId)}/${encodeURIComponent(grantId)}`;
}

/** The query string of one grant list page: the page size and the cursor. */
export function grantListPath(assetId: string, limit: number, cursor: string | null): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor !== null) params.set('cursor', cursor);
  return `${grantsPath(assetId)}?${params.toString()}`;
}

export function listGrantsPage(
  t: Transport,
  assetId: string,
  cursor: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<AssetGrantPageResponse> {
  return t.request<AssetGrantPageResponse>({ method: 'GET', path: grantListPath(assetId, limit, cursor), signal });
}

export function createGrant(t: Transport, assetId: string, body: CreateGrantRequest): Promise<AssetGrantResponse> {
  return t.request<AssetGrantResponse>({ method: 'POST', path: grantsPath(assetId), body });
}

export function updateGrant(
  t: Transport,
  assetId: string,
  grantId: string,
  body: PatchGrantRequest,
): Promise<AssetGrantResponse> {
  return t.request<AssetGrantResponse>({ method: 'PATCH', path: grantPath(assetId, grantId), body });
}

export function removeGrant(t: Transport, assetId: string, grantId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: grantPath(assetId, grantId) });
}

function shareLinksPath(assetId: string): string {
  return `${assetPath(assetId)}/share-links`;
}

function shareLinkPath(assetId: string, linkId: string): string {
  return `${shareLinksPath(assetId)}/${encodeURIComponent(linkId)}`;
}

/** The query string of one share-link list page: the page size and the cursor. */
export function shareLinkListPath(assetId: string, limit: number, cursor: string | null): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor !== null) params.set('cursor', cursor);
  return `${shareLinksPath(assetId)}?${params.toString()}`;
}

export function listShareLinksPage(
  t: Transport,
  assetId: string,
  cursor: string | null,
  limit: number,
  signal?: AbortSignal,
): Promise<ShareLinkPageResponse> {
  return t.request<ShareLinkPageResponse>({ method: 'GET', path: shareLinkListPath(assetId, limit, cursor), signal });
}

export function createShareLink(
  t: Transport,
  assetId: string,
  body: CreateShareLinkRequest,
): Promise<CreatedShareLinkResponse> {
  return t.request<CreatedShareLinkResponse>({ method: 'POST', path: shareLinksPath(assetId), body });
}

export function updateShareLink(
  t: Transport,
  assetId: string,
  linkId: string,
  body: PatchShareLinkRequest,
): Promise<ShareLinkResponse> {
  return t.request<ShareLinkResponse>({ method: 'PATCH', path: shareLinkPath(assetId, linkId), body });
}

export function revokeShareLink(t: Transport, assetId: string, linkId: string): Promise<void> {
  return t.request<void>({ method: 'DELETE', path: shareLinkPath(assetId, linkId) });
}

/** Opens a share link by its token. The token travels in the body, never in a URL or a query key. */
export function openShareLink(t: Transport, body: OpenShareLinkRequest): Promise<OpenedShareLinkResponse> {
  return t.request<OpenedShareLinkResponse>({ method: 'POST', path: '/v1/workspace/share-links/open', body });
}
