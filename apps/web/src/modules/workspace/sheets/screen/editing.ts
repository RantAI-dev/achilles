/**
 * The one edit of an editor. It belongs to the ids of a cell, not to a place, and its text is the
 * same in the cell and in the formula bar.
 */
import { parseInput } from '../calc/parseInput';
import { anchorOf, selectCell } from '../grid/selection';
import type { AfterCommit, Area, GridEdit, Pos } from '../grid/types';
import type { ActionReturn, SheetView } from '../model/types';
import { contentOf, FORMULAS_UNAVAILABLE, writeFor, type Write } from './cellContent';
import type { Controller } from './controller';
import { stepFrom } from './movePos';
import { canPoint, referenceTo } from './pointing';
import { NO_LONGER_EDITABLE, REFUSAL_TEXT, REST_NOT_WRITTEN, STILL_WRITING } from './refusalText';

export interface Edit {
  sheet: string;
  row: string;
  col: string;
  text: string;
  /** What the edit opened with; null for a formula that could not be shown. */
  opened: string | null;
  from: 'cell' | 'bar';
  problem: string | null;
  caret: number;
  /** The part of the text the last pointing wrote, which the next one replaces. */
  span: [start: number, end: number] | null;
  /** A caret the screen has to set in the field that has the focus. */
  moveCaret: number | null;
}

export class Editing {
  edit: Edit | null = null;
  composing = false;
  /** The structure changed during a composition and is not passed on yet. */
  private held = false;
  private swallow = false;

  constructor(private readonly c: Controller) {}

  /** True while a selection the grid reports must not be taken. */
  holdsSelection(): boolean {
    return this.swallow || this.edit?.sheet === this.c.sheetId;
  }

  start = (at: Pos, typed: string | null, from: 'cell' | 'bar' = 'cell'): void => {
    const { c } = this;
    if (c.readOnly || !c.workbook) return;
    const view = c.view();
    const { row, col } = anchorOf(view.merges, at);
    const rowId = view.rowAt(row);
    const colId = view.colAt(col);
    if (rowId === undefined || colId === undefined) return;
    const opened = contentOf(c.workbook.model, view, row, col, c.text);
    if (typed === null && opened === null) return c.say(FORMULAS_UNAVAILABLE, 'cell');
    const text = typed ?? (opened as string);
    this.edit = { sheet: view.id, row: rowId, col: colId, text, opened, from, problem: null, caret: text.length, span: null, moveCaret: null };
    c.callout = null;
    c.emit();
  };

  setText(text: string, caret: number): void {
    const { edit } = this;
    if (!edit) return;
    Object.assign(edit, { text, caret, problem: null, span: null });
    this.c.emit();
  }

  /** A click in the grid now writes a reference. */
  pointing(): boolean {
    const { edit } = this;
    if (!edit || this.composing || this.c.text.getSnapshot() !== 'ready') return false;
    return (edit.span !== null && edit.span[1] === edit.caret) || canPoint(edit.text, edit.caret);
  }

  /** A formula goes on while another sheet is looked at, so that it can name a cell there. */
  keepsAcrossSheets(): boolean {
    const { edit } = this;
    // The grid places an open edit on the shown sheet, so under an input method that sheet stays.
    if (this.composing) return false;
    return this.pointing() || (edit !== null && edit.sheet !== this.c.sheetId && edit.text.startsWith('='));
  }

  /** The shown sheet goes away under an input method: the edit ends before another takes its place. */
  endComposition(): void {
    if (this.composing && this.edit && !this.commit()) this.drop('the sheet shown was removed');
  }

  point = (area: Area): void => {
    const { c, edit } = this;
    if (!edit || !this.pointing()) return;
    const view = c.view();
    const sheet = view.id === edit.sheet ? undefined : c.tabs.find((tab) => tab.id === view.id)?.name;
    const reference = referenceTo(area, view, view.merges, sheet);
    const [start, end] = edit.span ?? [edit.caret, edit.caret];
    const caret = start + reference.length;
    const text = edit.text.slice(0, start) + reference + edit.text.slice(end);
    Object.assign(edit, { text, caret, moveCaret: caret, span: [start, caret], problem: null });
    c.emit();
  };

  /** The caret moved without the text changing. */
  noteCaret(caret: number): void {
    const { edit } = this;
    if (!edit || edit.caret === caret) return;
    const was = this.pointing();
    edit.caret = caret;
    edit.span = null;
    if (was !== this.pointing()) this.c.emit();
  }

  setFrom(from: 'cell' | 'bar'): void {
    if (!this.edit || this.edit.from === from) return;
    this.edit.from = from;
    this.c.emit();
  }

  /** Where the edited cell is now, on its own sheet. */
  position(): Pos | null {
    const { edit } = this;
    if (!edit || !this.c.workbook) return null;
    const view = this.c.view(edit.sheet);
    const row = view.rowOf(edit.row);
    const col = view.colOf(edit.col);
    return row === null || col === null ? null : { row, col };
  }

  gridEdit(): GridEdit | null {
    const { edit } = this;
    const at = this.position();
    if (!edit || !at) return null;
    if (edit.sheet === this.c.sheetId) return { at, text: edit.text, from: edit.from };
    // A reference is being pointed at on another sheet; the grid still needs a cell of this one.
    const view = this.c.view();
    const clamped = { row: Math.min(at.row, view.rowCount), col: Math.min(at.col, view.colCount) };
    return { at: clamped, text: edit.text, from: 'bar' };
  }

  /** Writes the edit. False when it stays open with a reason. */
  commit(): boolean {
    const { c, edit } = this;
    if (!edit) return true;
    this.flushStructure();
    const at = this.position();
    if (!c.workbook || !at) {
      this.drop('the cell was deleted');
      return true;
    }
    if (edit.text === edit.opened) {
      this.close();
      return true;
    }
    const view = c.view(edit.sheet);
    const write = writeFor(c.workbook.model, view, at.row, at.col, edit.text, c.text, c.today());
    if (write.kind === 'problem') return this.keep(write.problem);
    if (c.progress) return this.keep(STILL_WRITING);
    const result = this.write(view, at, edit, write);
    // A promise comes only behind a large action, which is refused above.
    if (!(result instanceof Promise)) {
      if ('refused' in result) return this.keep(REFUSAL_TEXT[result.refused]);
      if (!('done' in result)) {
        this.drop(('readOnly' in result ? NO_LONGER_EDITABLE : REST_NOT_WRITTEN).toLowerCase());
        return true;
      }
    }
    this.close();
    return true;
  }

  private write(view: SheetView, at: Pos, edit: Edit, write: Extract<Write, { kind: 'write' }>): ActionReturn {
    const { c } = this;
    const { actions } = c.workbook!.model;
    const history = c.history!;
    const value = () => actions.setCells(edit.sheet, [[at.row, at.col, write.value]]);
    const { numFmt } = write;
    if (numFmt === undefined || numFmt === view.styleAt(at.row, at.col)?.numFmt) return history.record(value);
    const area = { top: at.row, left: at.col, bottom: at.row, right: at.col };
    return history.recordFormatted(edit.sheet, `${edit.row}:${edit.col}`, () => actions.setStyle(edit.sheet, area, { numFmt }), value);
  }

  private keep(problem: string): false {
    this.edit!.problem = problem;
    this.c.emit();
    return false;
  }

  /** The grid commits, then reports the selection it wants. */
  commitFromGrid = (after: AfterCommit): void => {
    const edit = this.edit;
    if (!edit) return;
    const away = edit.sheet !== this.c.sheetId;
    const from = this.position();
    const committed = this.commit();
    // Committing by a click keeps what was clicked.
    if (committed && !(away && after !== 'stay')) return;
    this.swallow = true;
    queueMicrotask(() => (this.swallow = false));
    if (committed && from) this.moveHome(edit.sheet, from, after);
  };

  /** A commit from the formula bar or the name box, where the editor moves the selection itself. */
  commitAndMove(after: AfterCommit): boolean {
    const edit = this.edit;
    if (!edit) return true;
    const from = this.position();
    if (!this.commit()) return false;
    if (from) this.moveHome(edit.sheet, from, after);
    return true;
  }

  private moveHome(sheet: string, from: Pos, after: AfterCommit): void {
    const { c } = this;
    if (!c.tabs.some((tab) => tab.id === sheet)) return;
    const stayed = after === 'stay' && sheet === c.sheetId;
    c.open(sheet);
    if (stayed) return;
    const view = c.view();
    c.place(selectCell(view.merges, stepFrom(view, from, after)));
    c.after.reveal = true;
  }

  cancel = (): void => {
    const { edit, c } = this;
    if (!edit) return;
    if (c.tabs.some((tab) => tab.id === edit.sheet)) c.open(edit.sheet);
    this.close();
  };

  private close(): void {
    this.edit = null;
    this.flushStructure();
    this.c.emit();
  }

  /** Ends the edit without writing, and offers what was typed. */
  drop(reason: string): void {
    const { edit } = this;
    if (!edit) return;
    this.edit = null;
    this.composing = false;
    this.flushStructure();
    if (edit.text !== edit.opened && edit.text !== '') this.c.notify(`Your edit was not saved: ${reason}.`, edit.text);
    this.c.emit();
  }

  documentChanged(): void {
    const { edit, c } = this;
    if (!edit || !c.workbook) return;
    if (!c.tabs.some((tab) => tab.id === edit.sheet)) {
      return this.drop(c.workbook.model.raw.order.includes(edit.sheet) ? 'its sheet was hidden' : 'its sheet was deleted');
    }
    const view = c.view(edit.sheet);
    if (view.rowOf(edit.row) === null) this.drop('its row was deleted');
    else if (view.colOf(edit.col) === null) this.drop('its column was deleted');
  }

  sessionChanged(): void {
    const { c } = this;
    if (!this.edit || !c.workbook || c.mayWrite(c.workbook.doc)) return;
    const { doc, phase, notice } = c.session.getSnapshot();
    // A lost right also reads the document anew; the right is what the person has to hear of.
    const reloading = notice?.kind !== 'accessLost' && (doc !== c.workbook.doc || phase === 'loading' || phase === 'joining');
    this.drop(reloading ? 'the document was reloaded' : 'you can no longer edit');
  }

  /** Rows, columns or names moved: an open formula follows, but never under an input method. */
  structureChanged(): void {
    this.held = true;
    if (!this.composing) this.flushStructure();
  }

  compositionEnd(): void {
    this.composing = false;
    this.flushStructure();
    // The structure that waited may have renamed a tab.
    this.c.emit();
  }

  private flushStructure(): void {
    const { c } = this;
    if (!this.held || !c.workbook) return;
    this.held = false;
    const next = c.workbook.structure();
    if (this.edit) this.retarget(this.edit, next);
    c.text.setStructure(next);
  }

  private retarget(edit: Edit, next: Parameters<Controller['text']['retarget']>[3]): void {
    const { c } = this;
    if (c.text.getSnapshot() !== 'ready') return;
    const locale = c.workbook!.model.raw.locale;
    const formula = (text: string) => text.startsWith('=') || parseInput(text, { locale, today: c.today() }).kind === 'formula';
    if (edit.opened !== null && formula(edit.opened)) {
      edit.opened = c.text.retarget(edit.opened, edit.sheet, edit.opened.length, next).text;
    }
    if (!formula(edit.text)) return;
    const moved = c.text.retarget(edit.text, edit.sheet, edit.caret, next);
    if (moved.text === edit.text) return;
    Object.assign(edit, { text: moved.text, caret: moved.caret, moveCaret: moved.caret, span: null });
    c.emit();
  }
}
