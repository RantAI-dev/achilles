// Tables on screen: what is chosen of one, what is done with it, and the keys and presses for that.
import { useEffect, useRef } from 'react';
import type { Page, TableBox, TableCell } from '../../deck';
import type { Placements } from '../../edit/transform';
import type { Refused } from '../../model/actions';
import type { BodyPlace, DeckModel } from '../../model/deckModel';
import type { TextEditorHandle, TextEditorProps } from '../../text/TextEditor';
import { isRefused, REFUSALS } from '../messages';
import { areaOf, cellsIn, following, shownAt } from './area';
import { useTableCommands } from './commands';
import { tableGestures } from './gestures';
import { tableOn, useChoice } from './useChoice';
import { useTableSteps } from './useTableSteps';

export interface TableGround {
  model: DeckModel;
  page: Page | null;
  selection: readonly string[];
  select: (ids: readonly string[]) => void;
  /** The open text and its editor. */
  text: { place: BodyPlace } | null;
  handle: TextEditorHandle | null;
  /** At once, not at the next render. */
  closeText: () => void;
  openText: (place: BodyPlace, at: TextEditorProps['at']) => void;
  editable: boolean;
  /** Shows the others where a box is being dragged to. */
  drag: (places: Placements | null) => void;
  /** The line that is seen, for a refusal. */
  say: (words: string) => void;
  /** Said to a screen reader only. */
  announce: (words: string) => void;
}

export function useTables(ground: TableGround) {
  const { model, page, say, announce } = ground;
  const choosing = useChoice(ground);
  const { table, rect, choose } = choosing;

  /** `false` once the refusal is said. */
  const done = <T>(result: T | Refused): result is T => {
    if (!isRefused(result)) return true;
    say(REFUSALS[result.refused]);
    return false;
  };

  /** The key of the text of a cell, made first where the cell has none. */
  const keyOf = (on: string, of: TableBox, cell: TableCell): string | null => {
    const key = model.actions.cellForTyping(on, of.id, of.rows[cell.row].id, of.cols[cell.col].id);
    return done(key) ? key : null;
  };

  const openCell = (of: TableBox, cell: TableCell, at: TextEditorProps['at'] = 'end') => {
    const key = page && keyOf(page.id, of, cell);
    if (page && key) ground.openText({ page: page.id, element: of.id, cell: key }, at);
  };

  /** A table that is opened without a cell is typed into at the chosen one, or the first. */
  const placeFor = (place: BodyPlace): BodyPlace => {
    if ('notes' in place || place.cell !== undefined || !ground.editable) return place;
    const of = tableOn(model.page(place.page), place.element);
    const cell = of && ((of.id === table?.id ? choosing.focus : undefined) ?? shownAt(of, 0, 0));
    const key = of && cell && keyOf(place.page, of, cell);
    return key ? { ...place, cell: key } : place;
  };

  /**
   * The cell Tab goes to, over covered ones; past the last one a row is added. `null` before the first.
   * `before` says what was done on the way.
   */
  const tabbed = (of: TableBox, cell: TableCell, step: 1 | -1): { table: TableBox; cell: TableCell; before: string } | null => {
    const next = following(of, cell, step);
    if (next) return { table: of, cell: next, before: '' };
    if (step < 0 || !page || !done(model.actions.insertRows(page.id, of.id, null, 1))) return null;
    const now = tableOn(model.page(page.id), of.id);
    const first = now && shownAt(now, now.rows.length - 1, 0);
    return now && first ? { table: now, cell: first, before: '1 row inserted. ' } : null;
  };

  /** Takes the words out of the chosen cells, as one step. */
  const empty = () => {
    if (!page || !table || !rect) return;
    const held = cellsIn(table, rect).some((cell) => cell.bodies.some((body) => body.paragraphs.some((paragraph) => paragraph.runs.length > 0)));
    // Where there were no words nothing is said.
    if (done(model.actions.emptyCells(page.id, table.id, areaOf(table, rect))) && held) announce('Cell text deleted');
  };

  const commands = useTableCommands(ground, choosing, done);
  const replaying = useTableSteps(ground, table?.id);
  /** The layer over the slide, which the page of the slide holds. */
  const layer = useRef<HTMLDivElement>(null);

  /** What the keys work on: the chosen cell, the open text of one, or the box of the table. */
  const home = () => {
    const slide = layer.current?.parentElement;
    const found = (selector: string) => slide?.querySelector<HTMLElement>(selector);
    return (
      found('[data-cell-focus]') ?? found('[data-text-layer] [contenteditable="true"]') ?? (table && found(`button[data-id="${CSS.escape(table.id)}"]`)) ?? found('[role="application"]') ?? null
    );
  };

  // Somebody else merged away the cell that is being typed in: its words have gone to the merged cell,
  // and what is typed now would not be seen. A cell that is gone with its row is the editor's to tell.
  const open = ground.text && 'element' in ground.text.place && ground.text.place.cell !== undefined ? ground.text.place : null;
  const covered = !!open && !!table && !choosing.typing && !!model.body(open);
  useEffect(() => {
    if (!covered) return;
    // Not at once: an editor cannot be taken away from inside an effect.
    queueMicrotask(ground.closeText);
    say('That cell was merged into another one.');
  }, [covered]);

  const tables = { ...choosing, ...commands, textRules: model.textRules, drag: ground.drag, replaying, layer, home, choose, openCell, placeFor, tabbed, empty };
  return { ...tables, ...tableGestures(ground, tables) };
}

export type Tables = ReturnType<typeof useTables>;
