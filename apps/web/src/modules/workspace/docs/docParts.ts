import { caretsPart } from './carets/part';
import type { DocPart } from './editor/parts';
import { imagesPart } from './insert/images';
import { tablesPart } from './insert/tables';

/** Each part of the editor adds itself with one line here. The order is the order on screen. */
export const DOC_PARTS: readonly DocPart[] = [
  imagesPart,
  tablesPart,
  caretsPart,
];
