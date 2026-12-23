import type { Pos } from './types';

/** 1 is A, 27 is AA. */
export function columnName(col: number): string {
  let name = '';
  for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

export const cellName = (pos: Pos): string => `${columnName(pos.col)}${pos.row}`;
