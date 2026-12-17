import type { AssetAccessResponse, AssetResponse } from '../../../api/clients/workspace';
import { isApiError } from '../../../api/errors';
import type { WorkspaceAsset, WorkspaceAssetType } from '../../../types/achilles';
import type { WorkspaceAssetContent } from '../../../types/workspaceAssetContent';

/**
 * Whether the server holds no file under the id: a 404 for a file the viewer cannot see, or a 400 for
 * an id that is not a UUID, which the Drive gives the files it makes in this session.
 */
export function isMissingOnServer(error: unknown): boolean {
  return isApiError(error) && (error.status === 404 || error.status === 400);
}

/** What the viewer may do with one open file, as the server's `access` says. */
export interface AssetRights {
  canEdit: boolean;
  canComment: boolean;
  canShare: boolean;
}

/** One open file in the shape the editors take, with the rights the server gave the viewer. */
export interface EditorAsset {
  asset: WorkspaceAsset;
  rights: AssetRights;
}

/** The kinds the editors open. The server's `file` kind has no editor, so it is not one of them. */
const EDITOR_TYPES: readonly WorkspaceAssetType[] = ['doc', 'sheet', 'slide', 'form', 'base'];

export function assetRights(access: AssetAccessResponse): AssetRights {
  const canEdit = access.role === 'owner' || access.role === 'editor';
  return {
    canEdit,
    canComment: canEdit || access.role === 'commenter',
    canShare: access.canShare,
  };
}

/**
 * The server's asset with its prototype content, shaped for the editors. Returns null for a kind
 * the editors do not open, because the header's icon map has no entry for it.
 */
export function toEditorAsset(
  response: AssetResponse,
  content: WorkspaceAssetContent = {}
): EditorAsset | null {
  const type = EDITOR_TYPES.find((t) => t === response.kind);
  if (type === undefined) return null;
  return {
    asset: {
      id: response.id,
      title: response.title,
      type,
      folder: content.folder ?? '',
      driveSection: 'my-drive',
      spaceId: response.space?.id,
      ownerId: response.owner.id,
      updatedAt: response.updatedAt,
      starred: response.isStarred,
      aiExcluded: content.aiExcluded,
      linkAccess: 'private',
      disableDownload: false,
      guests: [],
      description: content.description ?? '',
      backingBaseId: content.backingBaseId,
      embeddedBaseId: content.embeddedBaseId,
      templateKind: content.templateKind,
      projectIds: content.projectIds,
      sheetCells: content.sheetCells,
    },
    rights: assetRights(response.access),
  };
}
