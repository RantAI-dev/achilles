import type { SpaceResponse } from '../../../api/clients/workspace';
import type { OrgRole, WorkspaceAssetType } from '../../../types/achilles';

/** The type filter of the Drive toolbar: every editor kind, plain files, or no filter. */
export type DriveTypeFilter = 'all' | WorkspaceAssetType | 'file';

/** A column the Drive list can sort by; the server names them `title`, `owner`, `updatedAt`, `kind`, `space`. */
export type DriveSortKey = 'title' | 'owner' | 'updatedAt' | 'kind' | 'space';

/** The sort direction; each key has a natural default (newest first for Modified, otherwise ascending). */
export type DriveSortDir = 'asc' | 'desc';

/** The shared empty Spaces map: what a row judges against before the caller's Spaces load. */
export const EMPTY_SPACES: ReadonlyMap<string, SpaceResponse> = new Map();

/** The direction a key starts in when the reader picks it: Modified newest first, the rest ascending. */
export const SORT_DEFAULT_DIR: Record<DriveSortKey, DriveSortDir> = {
  title: 'asc',
  owner: 'asc',
  updatedAt: 'desc',
  kind: 'asc',
  space: 'asc',
};

/** The least of a file the row, card and menu actions need: its id, title, kind and place. */
export interface AssetActionTarget {
  id: string;
  title: string;
  kind: string;
  spaceId: string | null;
}

/** A link target also names its owner, for the shape the project dialog takes. */
export interface LinkAssetTarget extends AssetActionTarget {
  ownerId: string;
}

/** The per-asset actions the drive's rows, grid cards, and open-asset header share. */
export interface DriveAssetActions {
  open: (assetId: string) => void;
  toggleStar: (asset: { id: string; isStarred: boolean }) => void;
  share: (assetId: string) => void;
  linkToProject: (asset: LinkAssetTarget) => void;
  moveToSpace: (asset: AssetActionTarget) => void;
  rename: (asset: { id: string; title: string }) => void;
  duplicate: (asset: { id: string }) => void;
  download: (asset: { id: string }) => void;
  trash: (asset: { id: string; title: string; kind?: string; type?: string }) => void;
  toggleAiExclusion: (asset: { id: string; aiExcluded: boolean }) => void;
}

/** The shape both Trash rules judge: its Trash stamp, its Space and the caller's role on it. */
type TrashRuleAsset = {
  trashedAt?: string | null;
  space?: { id: string } | null;
  access: { role: string };
};

/**
 * Whether the caller owns the asset or manages its Space, as the server judges both Trash moves
 * (owner, or Space `canManage`): the row's `role` names the owner, and the Spaces list names
 * managers — org admins included on company and team Spaces, as the server derives `canManage`.
 * A direct editor grant reads `editor` too, so role alone would wrongly offer Trash to a grantee.
 */
function mayTrashOrRestore(asset: TrashRuleAsset, spacesById: ReadonlyMap<string, SpaceResponse>): boolean {
  if (asset.access.role === 'owner') return true;
  if (!asset.space) return false;
  return spacesById.get(asset.space.id)?.access.canManage === true;
}

/** Whether the caller may move this asset to Trash, as the server judges it. */
export function mayTrashAsset(asset: TrashRuleAsset, spacesById: ReadonlyMap<string, SpaceResponse>): boolean {
  if (asset.trashedAt) return false;
  return mayTrashOrRestore(asset, spacesById);
}

/**
 * Whether the caller may restore (or permanently delete) this trashed asset, as the server judges
 * it: the same owner-or-Space-manager rule, with no direct-grant shortcut. Anyone else who can
 * read the trashed file gets no Restore — the server would refuse it.
 */
export function mayRestoreAsset(asset: TrashRuleAsset, spacesById: ReadonlyMap<string, SpaceResponse>): boolean {
  if (!asset.trashedAt) return false;
  return mayTrashOrRestore(asset, spacesById);
}

/**
 * Whether the caller may set this asset's AI exclusion, as the server judges the PATCH:
 * an org owner or admin on a live asset (the server re-reads the membership under the row
 * lock, so a demoted admin is refused there). Viewer standing is already proven by the
 * asset being listed or open, which is all the server asks besides the org role.
 */
export function mayToggleAssetAiExclusion(orgRole: OrgRole, asset: { trashedAt?: string | null }): boolean {
  if (asset.trashedAt) return false;
  return orgRole === 'owner' || orgRole === 'admin';
}
