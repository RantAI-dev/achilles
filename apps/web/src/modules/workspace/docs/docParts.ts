import { caretsPart } from './carets/part';
import { commentsPart } from './comments/commentsPart';
import type { DocPart } from './editor/parts';
import { imagesPart } from './insert/images';
import { pastePart } from './insert/paste';
import { tablesPart } from './insert/tables';
import { mentionsPart } from './mentions/mentionsPart';
import { slashPart } from './slash/slashPart';

/** Each part of the editor adds itself with one line here. The order is the order on screen. */
export const DOC_PARTS: readonly DocPart[] = [
  imagesPart,
  tablesPart,
  pastePart,
  commentsPart,
  mentionsPart,
  slashPart,
  caretsPart,
];
