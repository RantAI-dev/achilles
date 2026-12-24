/** A `SheetEditor` on a real document session over the fake room, and what a person does with it. */
import { act, fireEvent, render, waitFor, type RenderResult } from '@testing-library/react';
import * as Y from 'yjs';
import { Harness, joined, type Tab } from '../../../../../../lib/docSync/__tests__/support/harness';
import type { DocSession } from '../../../../../../lib/docSync/types';
import { createSheetModel } from '../../../model/sheetModel';
import { SHEET_SEED } from '../../../model/seed';
import type { SheetModel } from '../../../model/types';
import { SheetEditor } from '../../SheetEditor';
import type { SheetClipboard } from '../../types';
import { testCalc, type TestCalc } from './calcPort';
import { StandInText } from './standInText';

export const GRID = { width: 1100, height: 500 };

type Hook = (run: () => void) => void;

/** happy-dom has no layout: the grid is told its size, as a browser would. */
export function useGridSize(beforeAll: Hook, afterAll: Hook): void {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  beforeAll(() => {
    for (const [name, size] of [['clientWidth', GRID.width], ['clientHeight', GRID.height]] as const) {
      originals.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          return this.hasAttribute('data-grid-scroller') ? size : 0;
        },
      });
    }
  });
  afterAll(() => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(HTMLElement.prototype, name, original);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    }
  });
}

/** The middle of a cell of a sheet with default sizes: the row numbers are 48 wide, the letters 24 high. */
export const at = (row: number, col: number) => ({ clientX: 48 + (col - 1) * 100 + 50, clientY: 24 + (row - 1) * 21 + 10 });

export interface Room {
  h: Harness;
  text: StandInText;
  calc: TestCalc;
}

/** A room whose sheet holds what `fill` writes. */
export function room(fill?: (model: SheetModel) => void, text = new StandInText()): Room {
  const h = new Harness({ lines: [] });
  Y.applyUpdate(h.room.doc, SHEET_SEED);
  if (fill) {
    const model = createSheetModel(h.room.doc, { editable: () => true });
    fill(model);
    model.destroy();
  }
  return { h, text, calc: testCalc() };
}

export interface Person {
  tab: Tab;
  session: DocSession;
  /** Writes of this person, without a screen. */
  model(): SheetModel;
}

export async function person(h: Harness, userId: string): Promise<Person> {
  const tab = h.tab(userId);
  const session = await act(() => joined(h, tab));
  let made: SheetModel | undefined;
  return {
    tab,
    session,
    model: () => (made ??= createSheetModel(session.getSnapshot().doc as Y.Doc, { editable: () => session.getSnapshot().editable })),
  };
}

export interface Mounted extends RenderResult, Room {
  me: Person;
  /** The textarea of the grid, which holds the focus. */
  input(): HTMLTextAreaElement;
  bar(): HTMLTextAreaElement;
  nameBox(): HTMLInputElement;
  /** What the grid shows in a cell. */
  cell(row: number, col: number): string;
  /** The stored content of a cell, as the server holds it. */
  stored(row: number, col: number, sheet?: string): unknown;
  serverModel<T>(read: (model: SheetModel) => T): T;
  click(row: number, col: number, init?: PointerEventInit): void;
  /** Typing over the selected cell, or on in the open edit. */
  type(value: string, caret?: number): void;
  key(key: string, init?: KeyboardEventInit): void;
  /** Delivers what is on the wire and lets the calculation finish. */
  settle(ms?: number): Promise<void>;
}

export interface MountOptions {
  clipboard?: SheetClipboard;
  userId?: string;
  /** The server knows filters. */
  filters?: boolean;
}

export async function mount(given: Room = room(), options: MountOptions = {}): Promise<Mounted> {
  const userId = options.userId ?? 'ada';
  const me = await person(given.h, userId);
  const view = render(
    <SheetEditor
      session={me.session}
      me={{ id: userId, displayName: 'Ada' }}
      text={given.text}
      startCalc={given.calc.start}
      today={() => ({ year: 2026, month: 12, day: 23 })}
      clipboard={options.clipboard}
      filters={options.filters}
    />,
  );
  const get = <T extends Element>(selector: string): T => {
    const found = view.container.querySelector<T>(selector);
    if (!found) throw new Error(`nothing matches ${selector}`);
    return found;
  };
  const settle = async (ms = 40) => {
    await act(() => given.h.settle());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    await act(() => given.h.settle());
  };
  await waitFor(() => get('[data-grid-scroller] textarea'));
  await settle(180);

  const input = () => get<HTMLTextAreaElement>('[data-grid-scroller] textarea');
  const serverModel = <T,>(read: (model: SheetModel) => T): T => {
    // A copy, so that reading leaves no listener on the room's document.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, given.h.room.snapshot());
    const model = createSheetModel(doc, { editable: () => false });
    try {
      return read(model);
    } finally {
      model.destroy();
    }
  };

  return Object.assign(view, given, {
    me,
    input,
    bar: () => get<HTMLTextAreaElement>('textarea[aria-label="Cell content"]'),
    nameBox: () => get<HTMLInputElement>('input[aria-label="Cell or area"]'),
    cell: (row: number, col: number) =>
      get(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`).textContent ?? '',
    stored: (row: number, col: number, sheet?: string) => serverModel((model) => model.view(sheet ?? model.raw.order[0]).cellAt(row, col)),
    serverModel,
    click(row: number, col: number, init: PointerEventInit = {}) {
      const surface = input().parentElement as HTMLElement;
      const press = { ...at(row, col), button: 0, pointerId: 1, pointerType: 'mouse', ...init };
      fireEvent.pointerDown(surface, press);
      fireEvent.pointerUp(surface, press);
    },
    type: (value: string, caret = value.length) =>
      void fireEvent.input(input(), { target: { value, selectionStart: caret, selectionEnd: caret } }),
    key: (key: string, init: KeyboardEventInit = {}) => void fireEvent.keyDown(input(), { key, ...init }),
    settle,
  });
}
