import { workspaceKindKey, type FeatureKey } from '../../api/access';
import type { WorkspaceAssetType } from '../../types/achilles';

/** The kinds a New menu creates directly; a Base has its own template dialog. */
export type CreatableKind = Exclude<WorkspaceAssetType, 'base'>;

const CREATE_KINDS: readonly { type: CreatableKind; label: string }[] = [
  { type: 'doc', label: 'Document' },
  { type: 'sheet', label: 'Spreadsheet' },
  { type: 'slide', label: 'Presentation' },
  { type: 'form', label: 'Form' },
];

/** The default title and description of a new file of each kind, as the context named them. */
export const CREATE_FILE_META: Record<
  WorkspaceAssetType,
  { title: string; description: string }
> = {
  doc: { title: 'Untitled Document', description: 'Collaborative document with inline comments.' },
  sheet: { title: 'Untitled Spreadsheet', description: 'Spreadsheet workbook with formulas.' },
  slide: { title: 'Untitled Presentation', description: 'Slide deck with presenter mode.' },
  form: { title: 'Untitled Form', description: 'Shareable form writing responses directly into Base.' },
  base: {
    title: 'Untitled Base',
    description: 'Custom relational table with Grid, Kanban, Dashboard, and Automation views.',
  },
};

/** The kinds whose editor this viewer has, so a New menu never offers a file that cannot be opened. */
export function creatableKinds(canAccess: (key: FeatureKey) => boolean) {
  return CREATE_KINDS.filter(({ type }) => canAccess(workspaceKindKey(type)));
}
