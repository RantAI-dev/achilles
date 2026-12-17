import type { WorkspaceAssetType } from '../../../types/achilles';

// Sharing moves to the API in a later task, so no list row, card, menu or opened file offers Share
// yet. This is the one switch: set it to true to bring Share back where the file's rights allow it.
export const SHARE_OPENED_FILE = false;

/** The type filter of the Drive toolbar: every editor kind, plain files, or no filter. */
export type DriveTypeFilter = 'all' | WorkspaceAssetType | 'file';

/** A column the Drive list can sort by; the server names them `title`, `owner`, `updatedAt`, `kind`, `space`. */
export type DriveSortKey = 'title' | 'owner' | 'updatedAt' | 'kind' | 'space';

/** The sort direction; each key has a natural default (newest first for Modified, otherwise ascending). */
export type DriveSortDir = 'asc' | 'desc';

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
}
