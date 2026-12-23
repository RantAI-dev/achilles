import type { DocSession } from '../../../../lib/docSync/types';
import type { CalcPort } from '../calc/protocol';
import type { CalcBook, CalcSheet } from '../calc/types';
import type { Area } from '../model/types';
import type { Controller } from './controller';

export interface SheetEditorProps {
  session: DocSession;
  me: { id: string; displayName: string };
  /** Turns typed text into the stored form and back. */
  text: SheetText;
  /** For tests; the default starts the calculation worker. */
  startCalc?: () => CalcPort;
  today?: () => { year: number; month: number; day: number };
  /** Without it, copy, cut and paste do nothing. */
  clipboard?: SheetClipboard;
}

export interface SheetClipboard {
  copy(event: ClipboardEvent): void;
  cut(event: ClipboardEvent): void;
  paste(event: ClipboardEvent): void;
  /** Told the editor it reads and writes, before any other call, until the returned call. */
  open?(controller: Controller): () => void;
  /** The area to outline on the shown sheet. */
  marked?(): Area | null;
  /** A key pressed in the grid while no cell is edited. */
  keyDown?(event: KeyboardEvent): void;
  /** A cut or a paste tried on a sheet that can only be read. */
  refused?(what: 'cut' | 'paste'): void;
  /** Entries for the cell menu, each with the keys that do the same. */
  menu?(): { label: string; keys: string; run(): void }[];
}

/** What the text functions need to know: order, names and axes, never cells. */
export interface SheetStructure {
  book: CalcBook;
  sheets: [id: string, sheet: Omit<CalcSheet, 'cells' | 'cellStyles'>][];
}

export interface SheetText {
  /** While it loads or after it failed, formulas cannot be edited, everything else can. */
  getSnapshot(): 'loading' | 'ready' | 'failed';
  subscribe(run: () => void): () => void;
  retry(): void;
  setStructure(structure: SheetStructure): void;
  /** By sheet id, the names to show: equal ones are made unique (R8 of docs/sheets.md). */
  shownNames?(): ReadonlyMap<string, string>;
  /** `=A1+1` typed in a sheet to the stored form with ids. An error is a formula that cannot be read. */
  toStable(text: string, sheet: string): { ok: string } | { error: 'syntax' | 'tooLong' };
  toA1(stored: string, sheet: string): string;
  /** Called with the new structure while the old one is still set: the typed text, finished or not, with its references moved. */
  retarget(text: string, sheet: string, caret: number, next: SheetStructure): { text: string; caret: number };
}
