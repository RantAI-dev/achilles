import type { RequestContext } from './auth';
import { handleCreateChatDoc } from './chatDocs';
import { DOC_COMMENT_ROUTE_SPECS } from './docCommentsRoutes';
import { DOC_VERSION_ROUTE_SPECS } from './docVersionsRoutes';
import { FILE_VERSION_ROUTE_SPECS } from './workspaceFileVersions';
import {
  handleCreateAsset,
  handleDuplicateAsset,
  handleGetAsset,
  handleListAssets,
  handleMoveAsset,
  handleRenameAsset,
  handleUpdateAssetAiExclusion,
} from './workspaceAssets';
import { handleStarAsset, handleUnstarAsset } from './workspaceAssetStars';
import { handleCreateGrant, handleDeleteGrant, handleListGrants, handleUpdateGrant } from './workspaceGrants';
import {
  handleCreateShareLink,
  handleListShareLinks,
  handleOpenShareLink,
  handleRevokeShareLink,
  handleUpdateShareLink,
} from './workspaceShareLinks';
import { handleGetWorkspaceSettings, handlePatchWorkspaceSettings } from './workspaceSettings';
import {
  handleListRemainingDirectGrants,
  handleRemoveAllRemainingDirectGrants,
} from './workspaceRemainingGrants';
import {
  handleListSpaceMembers,
  handleRemoveSpaceMember,
  handleSetSpaceMember,
} from './workspaceSpaceMembers';
import {
  handleCreateSpace,
  handleDeleteSpace,
  handleGetSpace,
  handleListSpaceRecovery,
  handleListSpaces,
  handleRecoverSpace,
  handleUpdateSpace,
} from './workspaceSpaces';
import {
  handleAttachWorkspaceFile,
  handleCreateWorkspaceUpload,
  handleDownloadAssetFile,
  handleDownloadShareLinkFile,
} from './workspaceFiles';
import { handleSetAssetThumbnail } from './workspaceThumbnail';
import { handleDownloadAssetImage, handleRegisterAssetImage } from './workspaceImages';
import {
  handleEmptyTrash,
  handleGetWorkspaceStorage,
  handlePurgeAsset,
  handleRestoreAsset,
  handleTrashAsset,
} from './workspaceTrash';

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/** `[pattern, caller, methods]` rows that `transport.ts` turns into routes; `'json'` marks axum's `Json` extractor. */
export const WORKSPACE_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler | [RouteHandler, 'json']>][] = [
  ['/v1/workspace/spaces', true, { GET: handleListSpaces, POST: handleCreateSpace }],
  ['/v1/workspace/spaces/recovery', true, { GET: handleListSpaceRecovery }],
  ['/v1/workspace/spaces/:spaceId/recover', true, { POST: handleRecoverSpace }],
  ['/v1/workspace/spaces/:spaceId', true, { GET: handleGetSpace, PATCH: handleUpdateSpace, DELETE: handleDeleteSpace }],
  ['/v1/workspace/spaces/:spaceId/members', true, { GET: handleListSpaceMembers }],
  [
    '/v1/workspace/spaces/:spaceId/members/:userId',
    true,
    { PUT: handleSetSpaceMember, DELETE: handleRemoveSpaceMember },
  ],
  [
    '/v1/workspace/spaces/:spaceId/members/:userId/remaining-direct-grants',
    true,
    { GET: handleListRemainingDirectGrants },
  ],
  [
    '/v1/workspace/spaces/:spaceId/members/:userId/remaining-direct-grants/remove-all',
    true,
    { POST: handleRemoveAllRemainingDirectGrants },
  ],
  // Under the chat routes' path, registered here because the Workspace owns what it creates.
  ['/v1/conversations/:conversationId/docs', true, { POST: handleCreateChatDoc }],
  ['/v1/workspace/settings', true, { GET: handleGetWorkspaceSettings, PATCH: handlePatchWorkspaceSettings }],
  ['/v1/workspace/assets', true, { GET: handleListAssets, POST: handleCreateAsset }],
  ['/v1/workspace/assets/:assetId', true, { GET: handleGetAsset, PATCH: handleRenameAsset, DELETE: handlePurgeAsset }],
  ['/v1/workspace/assets/:assetId/ai-exclusion', true, { PATCH: handleUpdateAssetAiExclusion }],
  ['/v1/workspace/assets/:assetId/trash', true, { POST: handleTrashAsset }],
  ['/v1/workspace/assets/:assetId/restore', true, { POST: handleRestoreAsset }],
  ['/v1/workspace/trash/empty', true, { POST: handleEmptyTrash }],
  ['/v1/workspace/storage', true, { GET: handleGetWorkspaceStorage }],
  ['/v1/workspace/assets/:assetId/duplicate', true, { POST: handleDuplicateAsset }],
  ['/v1/workspace/assets/:assetId/move', true, { POST: handleMoveAsset }],
  ['/v1/workspace/assets/:assetId/star', true, { PUT: handleStarAsset, DELETE: handleUnstarAsset }],
  ['/v1/workspace/assets/:assetId/grants', true, { GET: handleListGrants, POST: handleCreateGrant }],
  [
    '/v1/workspace/assets/:assetId/grants/:grantId',
    true,
    { PATCH: handleUpdateGrant, DELETE: handleDeleteGrant },
  ],
  ['/v1/workspace/assets/:assetId/share-links', true, { GET: handleListShareLinks, POST: handleCreateShareLink }],
  [
    '/v1/workspace/assets/:assetId/share-links/:linkId',
    true,
    { PATCH: handleUpdateShareLink, DELETE: handleRevokeShareLink },
  ],
  ['/v1/workspace/share-links/open', true, { POST: handleOpenShareLink }],
  ['/v1/workspace/share-links/download', true, { POST: handleDownloadShareLinkFile }],
  ['/v1/workspace/uploads', true, { POST: handleCreateWorkspaceUpload }],
  ['/v1/workspace/files', true, { POST: handleAttachWorkspaceFile }],
  ['/v1/workspace/assets/:assetId/thumbnail', true, { PUT: handleSetAssetThumbnail }],
  ['/v1/workspace/assets/:assetId/download', true, { GET: handleDownloadAssetFile }],
  ['/v1/workspace/assets/:assetId/images', true, { POST: handleRegisterAssetImage }],
  ['/v1/workspace/assets/:assetId/images/:blobId/download', true, { GET: handleDownloadAssetImage }],
  ...FILE_VERSION_ROUTE_SPECS,
  // A document is a workspace asset: its comment and mention routes live beside the asset ones.
  ...DOC_COMMENT_ROUTE_SPECS,
  ...DOC_VERSION_ROUTE_SPECS,
];
