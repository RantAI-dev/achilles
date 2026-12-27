// The Drive on the demo door with the socket of the budget sheet played by the fake room, and what a
// person does with the grid of the screen.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as Y from 'yjs';
import { ALEX_ID, mountDrive, openWorkspaceAsset, PersonaSwitcher } from '../../../drive/__tests__/demoDriveHarness';
import { screenSetup, type Screen, type ScreenOptions } from '../../../docs/__tests__/screenHarness';
import { SHEET_CHOICE_KEY } from '../../../docs/liveEditor';
import { loadCalcEngine } from '../../calc/engine';
import type { FromWorker, ToWorker } from '../../calc/protocol';
import { runWorkerProgram } from '../../calc/workerProgram';
import { SHEET_SEED } from '../../model/seed';
import { createSheetModel } from '../../model/sheetModel';
import type { SheetModel } from '../../model/types';
import { at, useGridSize } from '../../screen/__tests__/support/mount';

export const BUDGET_ID = '461c34b1-cc61-5594-941f-bcff5bc1d770';
export const BUDGET_TITLE = 'Q4 Marketing Budget';
export { ALEX_ID };

/** The worker's program run in the page, over the engine `load` gives. */
class PageWorker {
  onmessage: ((event: { data: FromWorker }) => void) | null = null;
  onerror: unknown = null;
  onmessageerror: unknown = null;
  private toWorker: (message: ToWorker) => void = () => {};
  private alive = true;

  constructor(load: Parameters<typeof runWorkerProgram>[1]) {
    runWorkerProgram(
      {
        post: (data) => queueMicrotask(() => this.alive && this.onmessage?.({ data })),
        onMessage: (run) => {
          this.toWorker = run;
        },
      },
      load,
    );
  }

  postMessage(message: ToWorker): void {
    const copy = structuredClone(message);
    queueMicrotask(() => this.alive && this.toWorker(copy));
  }

  terminate(): void {
    this.alive = false;
  }
}

/** A worker whose engine cannot be loaded, so nothing is calculated. */
export class NoEngineWorker extends PageWorker {
  static started = 0;

  constructor() {
    super(() => Promise.reject(new Error('no engine')));
    NoEngineWorker.started += 1;
  }
}

/** The worker with the real engine. */
export class EngineWorker extends PageWorker {
  constructor() {
    super(loadCalcEngine);
  }
}

type Hook = (run: () => void) => void;

/** happy-dom has no layout and runs no module worker. */
export function useSheetBrowser(beforeAll: Hook, afterAll: Hook, worker: new () => PageWorker = NoEngineWorker): void {
  useGridSize(beforeAll, afterAll);
  const real = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  beforeAll(() => {
    Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: worker });
  });
  afterAll(() => {
    if (real) Object.defineProperty(globalThis, 'Worker', real);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
}

export interface SheetScreenOptions extends Omit<ScreenOptions, 'lines' | 'before'> {
  /** What the room's sheet holds before anybody joins. */
  fill?: (model: SheetModel) => void;
  before?: ScreenOptions['before'];
}

/** Opens the budget sheet in the Drive. */
export function openSheet(options: SheetScreenOptions = {}): Screen {
  const { screen: doc, runtime } = screenSetup({ ...options, lines: [] });
  Y.applyUpdate(doc.h.room.doc, SHEET_SEED);
  if (options.fill) {
    const model = createSheetModel(doc.h.room.doc, { editable: () => true });
    options.fill(model);
    model.destroy();
  }
  options.before?.(doc.h);
  if (options.chosen !== false) localStorage.setItem(SHEET_CHOICE_KEY, 'on');
  mountDrive(runtime, { extra: <PersonaSwitcher />, ...options.mount });
  act(() => openWorkspaceAsset!(BUDGET_ID));
  return doc;
}

export const root = () => document.querySelector('[data-sheet-screen]') as HTMLElement;

const found = <T extends Element>(selector: string): T => {
  const element = root()?.querySelector<T>(selector);
  if (!element) throw new Error(`nothing on the sheet screen matches ${selector}`);
  return element;
};

export const input = () => found<HTMLTextAreaElement>('[data-grid-scroller] textarea');
export const bar = () => found<HTMLTextAreaElement>('textarea[aria-label="Cell content"]');
export const nameBox = () => found<HTMLInputElement>('input[aria-label="Cell or area"]');
export const cell = (row: number, col: number) =>
  found(`[role="grid"] [role="row"][aria-rowindex="${row + 1}"] [role="gridcell"][aria-colindex="${col + 1}"]`).textContent ?? '';

export function click(row: number, col: number): void {
  const surface = input().parentElement as HTMLElement;
  const press = { ...at(row, col), button: 0, pointerId: 1, pointerType: 'mouse' };
  fireEvent.pointerDown(surface, press);
  fireEvent.pointerUp(surface, press);
}

export const type = (value: string) => void fireEvent.input(input(), { target: { value } });
export const key = (name: string, init: KeyboardEventInit = {}) => void fireEvent.keyDown(input(), { key: name, ...init });

/** Types into a cell and writes it with Enter. */
export function write(row: number, col: number, value: string): void {
  click(row, col);
  type(value);
  key('Enter');
}

/** The line that says where the document stands; hidden, as an open dialog hides the screen. */
export const status = () => within(root()).getAllByRole('status', { hidden: true })[0].textContent;
export const notice = () => within(root()).queryByRole('alert', { hidden: true })?.textContent ?? null;

/** What the room's sheet holds, as the server would. */
export function stored<T>(doc: Screen, read: (model: SheetModel) => T): T {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, doc.h.room.snapshot());
  const model = createSheetModel(copy, { editable: () => false });
  try {
    return read(model);
  } finally {
    model.destroy();
  }
}

export const storedCell = (doc: Screen, row: number, col: number) =>
  stored(doc, (model) => model.view(model.raw.order[0]).cellAt(row, col));

/** Delivers what is on the wire and lets the calculation and the screen finish. */
export async function settle(doc: Screen, ms = 40): Promise<void> {
  await doc.settle();
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  await doc.settle();
}

/** The screen with its session joined or waiting, as far as the room allows. */
export async function opened(options: SheetScreenOptions = {}): Promise<Screen> {
  const doc = openSheet(options);
  await screen.findByRole('button', { name: 'Editor options' }, { timeout: 8000 });
  await waitFor(() => {
    if (doc.loads() === 0) throw new Error('the sync client was not asked for');
  });
  await doc.settle();
  await waitFor(() => input(), { timeout: 8000 });
  await settle(doc, 180);
  return doc;
}
