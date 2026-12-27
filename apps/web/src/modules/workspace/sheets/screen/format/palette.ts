/**
 * The colours offered for text, fills and lines. They are written into the document and must look
 * the same for everyone who opens it, so they are fixed values and not tokens of the page's theme.
 */
import { TAB_COLORS } from '../sheetCommands';

export const PALETTE: readonly (readonly [name: string, color: string])[] = [
  ['Black', '#000000'],
  ...TAB_COLORS,
  ['Light grey', '#D9D9D9'],
  ['White', '#FFFFFF'],
  ['Light red', '#F4CCCC'],
  ['Light orange', '#FCE5CD'],
  ['Light yellow', '#FFF2CC'],
  ['Light green', '#D9EAD3'],
  ['Light blue', '#CFE2F3'],
  ['Light purple', '#D9D2E9'],
];
