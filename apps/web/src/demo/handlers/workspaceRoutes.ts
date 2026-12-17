import type { RequestContext } from './auth';
import {
  handleCreateAsset,
  handleDuplicateAsset,
  handleGetAsset,
  handleListAssets,
  handleMoveAsset,
  handleRenameAsset,
} from './workspaceAssets';
import { handleStarAsset, handleUnstarAsset } from './workspaceAssetStars';
import { handleCreateGrant, handleDeleteGrant, handleListGrants, handleUpdateGrant } from './workspaceGrants';
import { handleGetWorkspaceSettings, handlePatchWorkspaceSettings } from './workspaceSettings';
import {
  handleListSpaceMembers,
  handleRemoveSpaceMember,
  handleSetSpaceMember,
} from './workspaceSpaceMembers';
import { handleCreateSpace, handleGetSpace, handleListSpaces, handleUpdateSpace } from './workspaceSpaces';

type RouteHandler = (ctx: RequestContext) => Response | Promise<Response>;

/** `[pattern, caller, methods]` rows that `transport.ts` turns into routes; `'json'` marks axum's `Json` extractor. */
export const WORKSPACE_ROUTE_SPECS: [string, boolean, Record<string, RouteHandler | [RouteHandler, 'json']>][] = [
  ['/v1/workspace/spaces', true, { GET: handleListSpaces, POST: [handleCreateSpace, 'json'] }],
  ['/v1/workspace/spaces/:spaceId', true, { GET: handleGetSpace, PATCH: [handleUpdateSpace, 'json'] }],
  ['/v1/workspace/spaces/:spaceId/members', true, { GET: handleListSpaceMembers }],
  [
    '/v1/workspace/spaces/:spaceId/members/:userId',
    true,
    { PUT: [handleSetSpaceMember, 'json'], DELETE: handleRemoveSpaceMember },
  ],
  ['/v1/workspace/settings', true, { GET: handleGetWorkspaceSettings, PATCH: [handlePatchWorkspaceSettings, 'json'] }],
  ['/v1/workspace/assets', true, { GET: handleListAssets, POST: [handleCreateAsset, 'json'] }],
  ['/v1/workspace/assets/:assetId', true, { GET: handleGetAsset, PATCH: [handleRenameAsset, 'json'] }],
  ['/v1/workspace/assets/:assetId/duplicate', true, { POST: [handleDuplicateAsset, 'json'] }],
  ['/v1/workspace/assets/:assetId/move', true, { POST: [handleMoveAsset, 'json'] }],
  ['/v1/workspace/assets/:assetId/star', true, { PUT: handleStarAsset, DELETE: handleUnstarAsset }],
  ['/v1/workspace/assets/:assetId/grants', true, { GET: handleListGrants, POST: [handleCreateGrant, 'json'] }],
  [
    '/v1/workspace/assets/:assetId/grants/:grantId',
    true,
    { PATCH: [handleUpdateGrant, 'json'], DELETE: handleDeleteGrant },
  ],
];
