import type { Ref } from 'react';
import type { DocSession } from '../../../../lib/docSync/types';
import type { CalcPort } from '../calc/protocol';
import type { CalcBook, CalcSheet } from '../calc/types';
import type { FilterCell, FilterCondition } from '../model/filterTypes';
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
  /** The server knows filters; an older one refuses their key. Without it none is added or changed. */
  filters?: boolean;
  /** Without it, copy, cut and paste do nothing. */
  clipboard?: SheetClipboard;
  /** For the one who shows the editor, to write the open edit before taking it away. */
  leave?: Ref<SheetLeave>;
  /** Typed text the editor could not write and can no longer show, as it goes away. */
  onLost?: (lost: LostText) => void;
}

export interface SheetLeave {
  /** False when the open edit cannot be written: it stays with its reason, and so should the editor. */
  write(): boolean;
  /** The id of the sheet whose tab is open; empty before the workbook has loaded. */
  sheetId(): string;
  /** True while a large change is still going into the document. */
  writing(): boolean;
  /** True while a filter leaves rows of the sheet out of view. */
  hidesRows(sheetId: string): boolean;
}

export interface LostText {
  /** What happened, as a notice of the editor would say it. */
  message: string;
  text: string;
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
  /** False when another try cannot bring them. Left out, it can. */
  canRetry?(): boolean;
  setStructure(structure: SheetStructure): void;
  /** By sheet id, the names to show: equal ones are made unique (R8 of docs/sheets.md). */
  shownNames?(): ReadonlyMap<string, string>;
  /** `=A1+1` typed in a sheet to the stored form with ids. An error is a formula that cannot be read. */
  toStable(text: string, sheet: string): { ok: string } | { error: 'syntax' | 'tooLong' };
  toA1(stored: string, sheet: string): string;
  /** Whether each cell passes; null while there is no instance to ask. */
  filterCells(condition: FilterCondition, cells: readonly FilterCell[]): boolean[] | null;
  /**
   * Called with the new structure while the old one is still set: the typed text, finished or not, with its references moved.
   * One reference alone comes back as exactly one, `#REF!` included: held structure changes are applied that way.
   */
  retarget(text: string, sheet: string, caret: number, next: SheetStructure): { text: string; caret: number };
}
