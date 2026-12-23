/** The styles of a paste, set as few rectangles as they make. */
import type { Area, SheetStyle, StyleChange } from '../model/types';
import { canonical, changeAllowed } from '../model/styles';

/** A cell of the pasted area, from 0, and the style it is to show. */
export interface Styled {
  row: number;
  col: number;
  style: SheetStyle;
}

export interface Block {
  area: Area;
  style: SheetStyle;
}

/** Cells of one style next to each other, row by row, become one rectangle. */
export function blocks(styled: readonly Styled[]): Block[] {
  const done: Block[] = [];
  /** Rectangles that the next row may still make taller, by their columns and style. */
  const open = new Map<string, Block>();
  let run: (Block & { key: string }) | null = null;
  const close = () => {
    if (!run) return;
    const { key, ...block } = run;
    const above = open.get(key);
    if (above && above.area.bottom === block.area.top - 1) above.area.bottom = block.area.bottom;
    else {
      if (above) done.push(above);
      open.set(key, block);
    }
    run = null;
  };
  for (const { row, col, style } of styled) {
    const text = canonical(style);
    if (run && run.area.top === row && run.area.right === col - 1 && canonical(run.style) === text) {
      run.area.right = col;
      run.key = `${run.area.left}:${col}:${text}`;
      continue;
    }
    close();
    run = { area: { top: row, left: col, bottom: row, right: col }, style, key: `${col}:${col}:${text}` };
  }
  close();
  return [...done, ...open.values()];
}

const FIELDS = ['numFmt', 'font', 'size', 'bold', 'italic', 'underline', 'strike', 'wrap', 'color', 'fill', 'align', 'vAlign'] as const;

/** The change that leaves a cell with exactly this style. */
export function exactly(style: SheetStyle): StyleChange {
  const change: Record<string, unknown> = {};
  for (const field of FIELDS) change[field] = style[field] ?? null;
  const edge = (side: 'top' | 'right' | 'bottom' | 'left') => style.border?.[side] ?? null;
  change.border = { top: edge('top'), right: edge('right'), bottom: edge('bottom'), left: edge('left') };
  return change as StyleChange;
}

/** A style the sheet would refuse is left out, so that it does not cost the others. */
export const taken = (style: SheetStyle | undefined): SheetStyle => (style && changeAllowed(exactly(style)) ? style : {});
