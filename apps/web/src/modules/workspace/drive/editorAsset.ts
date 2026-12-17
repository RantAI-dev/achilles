import type { AssetAccessResponse, AssetResponse } from '../../../api/clients/workspace';
import type { WorkspaceAsset, WorkspaceAssetType } from '../../../types/achilles';
import type { WorkspaceAssetContent } from '../../../types/workspaceAssetContent';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** False for a file the Drive made in this session only: its id is not a UUID, so the server has no such file. */
export function isServerAssetId(assetId: string): boolean {
  return UUID.test(assetId);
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
  /** The Space's name, or null for a file in no Space the viewer can see. */
  spaceName: string | null;
  ownerName: string;
}

/** The kinds the editors open. The server's `file` kind has no editor, so it is not one of them. */
const EDITOR_TYPES: readonly WorkspaceAssetType[] = ['doc', 'sheet', 'slide', 'form', 'base'];

const ROLE_RANK: Record<string, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 };

/**
 * The rights one open file carries: the normal read's answer, raised only by a share link's own
 * higher role (never its Share or Move); a trashed file takes nothing from the link. With no
 * normal read, the link alone gives its role and no Share or Move. No answer at all: null.
 */
export function effectiveRights(
  normal: AssetResponse | null,
  link: { asset: AssetResponse; linkRole: string } | null
): AssetRights | null {
  if (normal) {
    const base = assetRights(normal.access);
    const rights = { ...base, canShare: base.canShare && !normal.trashedAt };
    if (!link || normal.trashedAt) return rights;
    if ((ROLE_RANK[link.linkRole] ?? 0) > (ROLE_RANK[normal.access.role] ?? 0)) {
      return {
        ...assetRights({ ...normal.access, role: link.linkRole }),
        canShare: rights.canShare,
        canMove: rights.canMove,
      };
    }
    return rights;
  }
  if (link) {
    return assetRights({
      ...link.asset.access,
      role: link.linkRole,
      canShare: false,
      canMove: false,
    });
  }
  return null;
}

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
  const rights = assetRights(response.access);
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
    // The server refuses every sharing change on a file in the trash.
    rights: { ...rights, canShare: rights.canShare && !response.trashedAt },
    spaceName: response.space?.name ?? null,
    ownerName: response.owner.displayName,
  };
}
