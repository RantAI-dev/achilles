/** Each refusal of the model in plain words. */
import type { ActionResult, Refusal } from '../model/types';

export const REFUSAL_TEXT: Record<Refusal, string> = {
  cells: 'The workbook is full, so no more cells can be filled',
  cellStyles: 'This workbook cannot hold more formatted cells',
  props: 'This workbook cannot hold more resized or hidden rows and columns',
  styles: 'This workbook cannot hold more different styles',
  rows: 'A sheet cannot have more rows',
  columns: 'A sheet cannot have more columns',
  axisIds: 'The workbook has no room for more rows or columns',
  sheets: 'The workbook cannot have more sheets',
  merges: 'The workbook cannot have more merged cells',
  names: 'The workbook cannot have more named ranges',
  textLength: 'This text is too long for one cell',
  formulaLength: 'This formula is too long',
  formula: 'This formula cannot be read',
  value: 'This value is not allowed',
  sheetName: 'This sheet name is not allowed',
  area: 'Those cells are not there any more',
  sheet: 'That sheet is not there any more',
  lastVisibleSheet: 'A workbook needs at least one visible sheet',
  arrayFormula: 'This would split an array formula',
  mergeCut: 'This would split merged cells',
  merged: 'Unmerge the cells first.',
  filter: 'This filter cannot be changed like that',
};

export const NO_LONGER_EDITABLE = 'You can no longer edit';
export const STILL_WRITING = 'Wait for the last change to finish';
// Why something typed was not saved. Not "was reloaded": the copy shown may join again as it is.
export const LOADED_AGAIN = 'the document had to be loaded again';
export const REST_NOT_WRITTEN = 'The document changed, so the rest of the change was not written';

/** The step is lost, and older ones can still be undone. */
export const STEP_FAILED = { undo: 'This step could not be undone.', redo: 'This step could not be redone.' };

/** Why an action was not done, or not all of it. */
export const stoppedBy = (result: Exclude<ActionResult, { done: true }>): string => {
  if ('refused' in result) return REFUSAL_TEXT[result.refused];
  if ('readOnly' in result) return NO_LONGER_EDITABLE;
  return result.reason ? REFUSAL_TEXT[result.reason] : REST_NOT_WRITTEN;
};

/** For an action that stopped after it had written something. */
export const partDone = (why: string | null): string => (why === null ? 'Only a part was done.' : `Only a part was done: ${why.toLowerCase()}.`);
