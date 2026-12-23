/** A parent for the grid, as the screen will be: it holds the selection and the edit. */
import { act, fireEvent, render, type RenderResult } from '@testing-library/react';
import { createRef, useEffect, useState } from 'react';
import { selectCell } from '../selection';
import { SheetGrid } from '../SheetGrid';
import type { GridEdit, GridSelection, GridSource, SheetGridHandle, SheetGridProps } from '../types';
import { recorder, source, text, type SourceSpec } from './paintScene';

export const WIDTH = 540;
export const HEIGHT = 224;
/** The middle of a cell of the default sheet: row numbers are 40 wide, the letters 24 high. */
export const at = (row: number, col: number) => ({ clientX: 40 + (col - 1) * 100 + 50, clientY: 24 + (row - 1) * 20 + 10 });

export type Log = [string, ...unknown[]];

export interface Controls {
  set(props: Partial<SheetGridProps> & { edit?: GridEdit | null; selection?: GridSelection }): void;
  emit(change: 'cells' | 'layout'): void;
}

export interface Setup {
  sheet?: SourceSpec;
  props?: Partial<SheetGridProps>;
  select?: [number, number];
  strict?: boolean;
}

export interface Harness extends RenderResult {
  log: Log[];
  /** The calls of one callback. */
  calls(name: string): unknown[][];
  controls: Controls;
  textarea: HTMLTextAreaElement;
  canvas: HTMLCanvasElement;
  scroller: HTMLElement;
  handle(): SheetGridHandle;
  drawn: ReturnType<typeof recorder>;
  selection(): GridSelection;
  edit(): GridEdit | null;
}

export const defaultCells = { '1,1': text('name'), '2,2': text('hello'), '3,3': text('x') };

export function mount(setup: Setup = {}): Harness {
  const log: Log[] = [];
  const listeners = new Set<(change: 'cells' | 'layout') => void>();
  const sheet: GridSource = {
    ...source({ cells: defaultCells, ...setup.sheet }),
    subscribe: (run) => {
      listeners.add(run);
      return () => listeners.delete(run);
    },
  };
  const drawn = recorder();
  const ref = createRef<SheetGridHandle>();
  const latest: { selection?: GridSelection; edit: GridEdit | null } = { edit: null };
  let override: Controls['set'] = () => {};
  const note = (name: string) => (...args: unknown[]) => void log.push([name, ...args]);

  function Parent() {
    const [row, col] = setup.select ?? [2, 2];
    const [selection, setSelection] = useState(() => selectCell(sheet.merges, { row, col }));
    const [edit, setEdit] = useState<GridEdit | null>(null);
    const [extra, setExtra] = useState<Partial<SheetGridProps>>(setup.props ?? {});
    useEffect(() => {
      override = ({ edit: nextEdit, selection: nextSelection, ...rest }) => {
        if (nextEdit !== undefined) setEdit(nextEdit);
        if (nextSelection) setSelection(nextSelection);
        setExtra((old) => ({ ...old, ...rest }));
      };
    }, []);
    latest.selection = selection;
    latest.edit = edit;
    return (
      <SheetGrid
        ref={ref}
        source={sheet}
        label="Budget"
        readOnly={false}
        selection={selection}
        onSelect={(next) => {
          note('select')(next);
          setSelection(next);
        }}
        edit={edit}
        onEditStart={(where, value) => {
          note('start')(where, value);
          setEdit({ at: where, text: value ?? sheet.cell(where.row, where.col)?.text ?? '', from: 'cell' });
        }}
        onEditText={(value) => {
          note('text')(value);
          setEdit((old) => old && { ...old, text: value });
        }}
        onEditCommit={(after) => {
          note('commit')(after);
          setEdit(null);
        }}
        onEditCancel={() => {
          note('cancel')();
          setEdit(null);
        }}
        pointing={false}
        onPoint={note('point')}
        peers={[]}
        onClear={note('clear')}
        onResize={note('resize')}
        onAutoSize={note('autosize')}
        onMenu={note('menu')}
        onCopy={note('copy')}
        onCut={note('cut')}
        onPaste={note('paste')}
        onUndo={note('undo')}
        onRedo={note('redo')}
        onShortcut={note('shortcut')}
        surface={{ context: () => drawn, size: () => ({ width: WIDTH, height: HEIGHT }) }}
        {...extra}
      />
    );
  }

  const result = render(<Parent />, { reactStrictMode: setup.strict });
  const textarea = result.container.querySelector('textarea') as HTMLTextAreaElement;
  const canvas = result.container.querySelector('canvas') as HTMLCanvasElement;
  return Object.assign(result, {
    log,
    calls: (name: string) => log.filter(([n]) => n === name).map(([, ...args]) => args),
    controls: {
      set: (props: Parameters<Controls['set']>[0]) => act(() => override(props)),
      emit: (change: 'cells' | 'layout') => act(() => listeners.forEach((run) => run(change))),
    },
    textarea,
    canvas,
    scroller: canvas.closest('[data-grid-scroller]') as HTMLElement,
    handle: () => ref.current as SheetGridHandle,
    drawn,
    selection: () => latest.selection as GridSelection,
    edit: () => latest.edit,
  });
}

export const key = (element: Element, value: string, mods: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(element, { key: value, ...mods });

/** What typing does to the textarea: the value changes and an input event follows. */
export const type = (element: HTMLTextAreaElement, value: string) => fireEvent.input(element, { target: { value } });

export function click(element: Element, point: { clientX: number; clientY: number }, init: PointerEventInit = {}) {
  fireEvent.pointerDown(element, { ...point, button: 0, pointerId: 1, pointerType: 'mouse', ...init });
  fireEvent.pointerUp(element, { ...point, button: 0, pointerId: 1, pointerType: 'mouse', ...init });
}

export function drag(element: Element, from: { clientX: number; clientY: number }, to: { clientX: number; clientY: number }) {
  const base = { button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(element, { ...base, ...from });
  fireEvent.pointerMove(element, { ...base, ...to });
  fireEvent.pointerUp(element, { ...base, ...to });
}

export const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
