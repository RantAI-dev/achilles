import type { AssetAccessResponse, AssetResponse } from '../../../api/clients/workspace';
import { isApiError } from '../../../api/errors';
import type { WorkspaceAsset, WorkspaceAssetType } from '../../../types/achilles';
import type { WorkspaceAssetContent } from '../../../types/workspaceAssetContent';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** False for a file the Drive made in this session only: its id is not a UUID, so the server has no such file. */
export function isServerAssetId(assetId: string): boolean {
  return UUID.test(assetId);
}

/** Whether the server refuses to show the file: it is gone, or the viewer may not see it. */
export function isMissingOnServer(error: unknown): boolean {
  return isApiError(error) && (error.status === 404 || error.status === 400);
}

/** What the viewer may do with one open file, as the server's `access` says. */
export interface AssetRights {
  canEdit: boolean;
  canComment: boolean;
  canShare: boolean;
  canMove: boolean;
}

/** One open file in the shape the editors take, with the rights the server gave the viewer. */
export interface EditorAsset {
  asset: WorkspaceAsset;
  rights: AssetRights;
  /** The Space's name, or null for a file in My Drive. */
  spaceName: string | null;
}

/** The kinds the editors open. The server's `file` kind has no editor, so it is not one of them. */
const EDITOR_TYPES: readonly WorkspaceAssetType[] = ['doc', 'sheet', 'slide', 'form', 'base'];

export function assetRights(access: AssetAccessResponse): AssetRights {
  const canEdit = access.role === 'owner' || access.role === 'editor';
  return {
    canEdit,
    canComment: canEdit || access.role === 'commenter',
    canShare: access.canShare,
    canMove: access.canMove,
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
    spaceName: response.space?.name ?? null,
  };
}
