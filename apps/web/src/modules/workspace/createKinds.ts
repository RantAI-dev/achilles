import { workspaceKindKey, type FeatureKey } from '../../api/access';
import type { WorkspaceAssetType } from '../../types/achilles';

/** The kinds a New menu creates directly; a Base has its own template dialog. */
const CREATE_KINDS: readonly { type: Exclude<WorkspaceAssetType, 'base'>; label: string }[] = [
  { type: 'doc', label: 'Document' },
  { type: 'sheet', label: 'Spreadsheet' },
  { type: 'slide', label: 'Presentation' },
  { type: 'form', label: 'Form' },
];

/** The kinds whose editor this viewer has, so a New menu never offers a file that cannot be opened. */
export function creatableKinds(canAccess: (key: FeatureKey) => boolean) {
  return CREATE_KINDS.filter(({ type }) => canAccess(workspaceKindKey(type)));
}
