/** What a paste says to a person. */
import type { Dropped } from '../clipboard/types';
import type { PastePlan } from '../clipboard/planPaste';

export const TOO_LARGE = 'This selection is too large to copy. Select less and try again.';

export const NO_ROOM: Record<Extract<PastePlan, { ok: false }>['reason'], string> = {
  rows: 'The paste would go past the last row a sheet can have, 200,000.',
  columns: 'The paste would go past the last column a sheet can have, 16,384.',
  cells: 'One paste cannot fill more than 250,000 cells.',
  merges: 'The paste would give the workbook more than 10,000 merged areas.',
};

const DROPPED: Record<Dropped, string> = {
  size: 'the end of a very large clipboard',
  rows: 'some rows',
  columns: 'some columns',
  cells: 'some cells',
  text: 'some long texts',
  merges: 'some merged cells',
  images: 'pictures',
  formulas: 'formulas (their values were pasted)',
};

export const notPasted = (dropped: Iterable<Dropped>): string =>
  `Not everything was pasted: ${[...dropped].map((what) => DROPPED[what]).join(', ')}.`;

export const NO_VALUE_YET = 'Some formulas had no value yet, so their cells were left as they were.';
export const CHANGED = 'The cut cells had changed, so they were pasted as a copy.';
export const CALLED_OFF = 'The cut was called off, so the cells were pasted as a copy.';
export const ONCE = 'Cut cells can be pasted once.';
export const READ_ONLY = {
  cut: 'You can only read this sheet, so nothing can be cut.',
  paste: 'You can only read this sheet, so nothing can be pasted.',
};
