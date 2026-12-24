/* A deck with one table of three rows and four columns on `s1`, and what a person does with it. */
import { act, fireEvent } from '@testing-library/react';
import type { TableBox } from '../../deck';
import type { DeckModel } from '../../model/deckModel';
import { EMU_PER_PX } from '../../stage/units';
import { boxes, mount, room } from './support';

export type View = Awaited<ReturnType<typeof mount>>;

/** Where the table stands, in the slide's CSS pixels, and the size of a cell. */
export const [LEFT, TOP, WIDE, HIGH] = [384, 300, 128, 40];
const FRAME = [LEFT, TOP, 4 * WIDE, 3 * HIGH].map((value) => value * EMU_PER_PX) as [number, number, number, number];

export const addTable = (model: DeckModel) => void model.actions.addTable('s1', 3, 4, FRAME);

export const deck = (more?: (model: DeckModel) => void) =>
  room((model) => {
    addTable(model);
    more?.(model);
  });

export const table = (view: View) => boxes(view.h).find((box): box is TableBox => box.kind === 'table')!;
/** The words of each shown cell, as `row,column`. */
export const words = (view: View) =>
  Object.fromEntries(
    table(view).cells.flatMap(({ row, col, bodies }) => {
      const found = bodies.flatMap((body) => body.paragraphs.flatMap((paragraph) => paragraph.runs.map((run) => ('text' in run ? run.text : '')))).join('');
      return found ? [[`${row},${col}`, found]] : [];
    }),
  );

/** The middle of a cell, as a pointer says it. */
export const over = (row: number, col: number) => ({ clientX: LEFT + WIDE * col + WIDE / 2, clientY: TOP + HIGH * row + HIGH / 2, pointerId: 1, button: 0, pointerType: 'mouse' });

export const point = async (view: View, row: number, col: number, init: Record<string, unknown> = {}, target: Element = view.app()) => {
  await act(async () => {
    fireEvent.pointerDown(target, { ...over(row, col), ...init });
    fireEvent.pointerUp(target, { ...over(row, col), ...init });
  });
  await view.settle();
};
/** One press chooses the table, the next the cell. */
export const choose = async (view: View, row: number, col: number) => {
  await point(view, row, col);
  await point(view, row, col);
};

export const key = async (view: View, name: string, init: KeyboardEventInit = {}) => {
  await act(async () => void view.key(name, init));
  await view.settle();
};

export const focused = () => document.activeElement?.getAttribute('aria-label') ?? null;
export const said = (view: View) => view.find('[data-announce]').textContent;
/** The rows and columns drawn as chosen, first and last. */
export const area = (view: View) => view.find('[data-area]')?.getAttribute('data-area') ?? null;
export const field = (view: View) => view.find('[data-text-layer] .ProseMirror');
export const put = async (view: View, text: string) => {
  const clipboardData = { getData: (type: string) => (type === 'text/plain' ? text : ''), types: ['text/plain'], files: [], items: [] };
  await act(async () => void fireEvent.paste(field(view), { clipboardData }));
  await view.settle();
};
export const tableChosen = (view: View) => view.box(table(view).id).getAttribute('aria-pressed') === 'true';
