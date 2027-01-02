import { workspaceKindKey } from '../../api/access';
import { useAccess } from '../../api/AccessProvider';
import { isClosedKind } from '../../lib/closedKinds';
import type { WorkspaceAssetType } from '../../types/achilles';
import { useOpensNewDocs, useOpensNewSheets, useOpensNewSlides } from './docs/liveEditor';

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

/**
 * Whether a file of a kind may be made here: the kind is not closed, and the viewer has its
 * editor or this browser chose its new screen. The new screens have no capability key, so a
 * server door only knows the choice. Every New menu and the create hook ask this, so a closed
 * kind is offered nowhere and made nowhere, on any door.
 */
export function useCanCreate(): (type: WorkspaceAssetType) => boolean {
  const { canAccess } = useAccess();
  const newScreen: Partial<Record<WorkspaceAssetType, boolean>> = {
    doc: useOpensNewDocs(),
    sheet: useOpensNewSheets(),
    slide: useOpensNewSlides(),
  };
  return (type) => !isClosedKind(type) && (canAccess(workspaceKindKey(type)) || newScreen[type] === true);
}

/** The kinds a New menu offers, so it never offers a file that cannot be opened. */
export function useCreatableKinds() {
  const canCreate = useCanCreate();
  return CREATE_KINDS.filter(({ type }) => canCreate(type));
}
