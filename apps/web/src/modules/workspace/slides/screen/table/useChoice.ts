// The table and the cells this person has chosen. A table is chosen as any box is; its cells are
// chosen beside that, and the choice goes with the table, a row or column of it, or the right to edit.
import { useRef, useState } from 'react';
import type { Page, TableBox, TableCell } from '../../deck';
import type { CellAt } from '../../model/actions';
import type { BodyPlace } from '../../model/deckModel';
import { placeOf, rectOf, shownAt, spotAt } from './area';

interface Ground {
  page: Page | null;
  selection: readonly string[];
  select: (ids: readonly string[]) => void;
  /** The open text. */
  text: { place: BodyPlace } | null;
  editable: boolean;
  /** Said to a screen reader only. */
  announce: (words: string) => void;
}

interface Choice {
  page: string;
  table: string;
  anchor: CellAt;
  focus: CellAt;
}

export const tableOn = (page: Page | null | undefined, id: string | undefined): TableBox | undefined =>
  page?.elements.find((element): element is TableBox => element.kind === 'table' && element.id === id && element.from === page.type);

/** The shown cell that holds the text of this key. */
export const holding = (table: TableBox, key: string) => table.cells.find((cell) => cell.bodies.some((body) => body.key === key));

const same = ([row, col]: CellAt, [other, along]: CellAt) => row === other && col === along;

export function useChoice({ page, selection, select, text, editable, announce }: Ground) {
  const [held, setHeld] = useState<Choice | null>(null);
  /** What is to take the focus once it is drawn. */
  const focusing = useRef<'cell' | 'slide' | null>(null);

  const open = text && 'element' in text.place && text.place.cell !== undefined ? { id: text.place.element, key: text.place.cell } : null;
  const table = editable ? tableOn(page, open?.id ?? (selection.length === 1 ? selection[0] : undefined)) : undefined;
  const typing = open && table ? holding(table, open.key) : undefined;

  let choice = held && table && held.page === page?.id && held.table === table.id && rectOf(table, held.anchor, held.focus) ? held : null;
  // While a text is open its cell is the chosen one, and stays it when the text closes.
  if (page && table && typing) {
    const spot = spotAt(table, typing.row, typing.col);
    if (!choice || !same(choice.focus, spot)) choice = { page: page.id, table: table.id, anchor: spot, focus: spot };
    if (selection.length !== 1 || selection[0] !== table.id) select([table.id]);
    focusing.current = 'cell';
  }
  if (choice !== held) setHeld(choice);

  const rect = table && choice ? rectOf(table, choice.anchor, choice.focus) : null;
  const at = table && choice ? placeOf(table, choice.focus) : null;
  const focus = table && at ? shownAt(table, ...at) : undefined;

  /** Chooses a cell, or with `extend` the area from where the choice began to it. */
  const choose = (of: TableBox, cell: TableCell, extend = false, before = '') => {
    if (!page) return;
    const spot = spotAt(of, cell.row, cell.col);
    const anchor = extend && choice?.table === of.id ? choice.anchor : spot;
    setHeld({ page: page.id, table: of.id, anchor, focus: spot });
    if (selection.length !== 1 || selection[0] !== of.id) select([of.id]);
    focusing.current = 'cell';
    announce(`${before}row ${cell.row + 1}, column ${cell.col + 1}`);
  };

  /** Chooses the cell at these two ids without a word: what was done is said instead. */
  const keep = (of: string, spot: CellAt) => {
    if (!page) return;
    setHeld({ page: page.id, table: of, anchor: spot, focus: spot });
    focusing.current = 'cell';
  };

  return { table, rect, focus, typing, focusing, choose, keep, clear: () => setHeld(null) };
}

export type Choosing = ReturnType<typeof useChoice>;
