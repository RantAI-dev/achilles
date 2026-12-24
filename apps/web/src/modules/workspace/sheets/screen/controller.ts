/**
 * The state of one open sheet editor, outside React: which sheet is open, what is selected on each
 * and what the person was told. A signal says when to render again.
 */
import type { DocSession } from '../../../../lib/docSync/types';
import { SheetFilters } from '../filter/sheetFilters';
import { selectCell } from '../grid/selection';
import type { GridAxisName, GridSelection, SheetGridHandle } from '../grid/types';
import type { ActionResult, ActionReturn, RawChange, Refusal, SheetTab, SheetView } from '../model/types';
import { Editing } from './editing';
import { NO_LONGER_EDITABLE, partDone, REFUSAL_TEXT, STEP_FAILED, STILL_WRITING, stoppedBy } from './refusalText';
import { sameSelection, toIds, toPositions, type IdSelection } from './selectionIds';
import { SCREEN_CLOSED } from './leaving';
import type { PeerPlace } from './sheetPresence';
import { Signal } from './signal';
import type { LostText, SheetText } from './types';
import type { Workbook } from './workbook';

export interface Notice {
  id: number;
  text: string;
  /** Typed text that was not written, offered for copying. */
  copy: string | null;
  /** For a half-done action: how many writes there were when it ended. Undo is offered while no more came. */
  undo: number | null;
}

/** Where a short reason is shown: at the selected cell or at the tabs. */
export type Place = 'cell' | 'tabs';

export interface Callout {
  text: string;
  place: Place;
}

export type Today = () => { year: number; month: number; day: number };

export class Controller {
  readonly signal = new Signal();
  readonly editing = new Editing(this);
  workbook: Workbook | null = null;
  /** The rows the filters of the document hide, while there is one. */
  filters: SheetFilters | null = null;
  grid: SheetGridHandle | null = null;
  sheetId = '';
  /** The sheets as the document names them. */
  private held: SheetTab[] = [];
  /** The other windows on the document, by connection. */
  readonly peers = new Map<string, PeerPlace>();
  notices: Notice[] = [];
  callout: Callout | null = null;
  /** A large action that is still being written. */
  progress: { done: number; total: number } | null = null;
  phone = false;
  /** The server knows filters. */
  filtering = false;
  /** Sizes columns or rows to their content; set by the grid, which measures. */
  fit: (axis: GridAxisName, from: number, to: number) => void = () => {};
  /** What the screen should do once it has rendered. */
  after: { reveal?: boolean; focusGrid?: boolean } = {};
  /** Set once the screen goes: text that would be offered on it is handed on. */
  handOn: ((lost: LostText) => void) | null = null;
  private readonly selections = new Map<string, IdSelection>();
  private shown: GridSelection | null = null;
  private noticeCount = 0;
  /** This person's writes to the document so far, undo and redo among them. */
  private writes = 0;
  private off: (() => void)[] = [];

  constructor(
    readonly session: DocSession,
    public text: SheetText,
    public today: Today,
  ) {}

  emit(): void {
    this.signal.emit();
  }

  /** The sheets as the screen names them. */
  get tabs(): SheetTab[] {
    const shown = this.text.shownNames?.();
    return shown ? this.held.map((tab) => ({ ...tab, name: shown.get(tab.id) ?? tab.name })) : this.held;
  }

  /** What a rename starts from. */
  storedName(sheetId: string): string {
    return this.held.find((tab) => tab.id === sheetId)?.name ?? '';
  }

  mayWrite(doc: unknown): boolean {
    const snapshot = this.session.getSnapshot();
    return snapshot.editable && snapshot.doc === doc && !this.phone;
  }

  get readOnly(): boolean {
    return !this.workbook || !this.mayWrite(this.workbook.doc);
  }

  /** Whether this person may add, change and take away filters. */
  get canFilter(): boolean {
    return this.filtering && !this.readOnly;
  }

  attach(workbook: Workbook): void {
    this.workbook = workbook;
    this.held = workbook.model.sheets();
    if (!this.tabs.some((tab) => tab.id === this.sheetId)) this.sheetId = this.tabs[0]?.id ?? workbook.model.raw.order[0];
    this.shown = null;
    this.text.setStructure(workbook.structure());
    this.off = [
      workbook.model.subscribe((changes, origin) => this.follow(changes, origin)),
      this.session.subscribe(() => {
        this.editing.sessionChanged();
        this.emit();
      }),
    ];
    this.filters = new SheetFilters(this, workbook);
    this.emit();
  }

  detach(): void {
    this.editing.drop('the document was reloaded');
    for (const off of this.off) off();
    this.off = [];
    this.filters?.destroy();
    this.filters = null;
    this.workbook = null;
    this.progress = null;
    this.emit();
  }

  /** The view of the open sheet. */
  view(sheetId = this.sheetId): SheetView {
    if (!this.workbook) throw new Error('no workbook');
    return this.workbook.model.view(sheetId);
  }

  selection(): GridSelection {
    const view = this.view();
    let held = this.selections.get(view.id);
    if (!held) this.selections.set(view.id, (held = toIds(view, selectCell(view.merges, { row: 1, col: 1 }))));
    const next = toPositions(view, held);
    if (!this.shown || !sameSelection(this.shown, next)) this.shown = next;
    return this.shown;
  }

  /** Moves the selection of the open sheet, also while a commit is under way. */
  place(selection: GridSelection): void {
    this.selections.set(this.sheetId, toIds(this.view(), selection));
    this.callout = null;
    this.emit();
  }

  /** What the grid reports. A commit that failed, or that went back to another sheet, is not moved off. */
  select = (selection: GridSelection): void => {
    if (this.editing.holdsSelection()) return;
    this.place(selection);
  };

  /** A tab the person picked. One whose open edit cannot be written stays, unless a formula goes on across it. */
  choose(sheetId: string): void {
    if (this.editing.keepsAcrossSheets() || this.editing.commitAndMove('stay')) this.open(sheetId);
  }

  open(sheetId: string): void {
    if (sheetId === this.sheetId) return;
    this.sheetId = sheetId;
    this.callout = null;
    this.emit();
  }

  say(text: string, place: Place): void {
    this.callout = { text, place };
    this.emit();
  }

  notify(text: string, copy: string | null = null, undo: number | null = null): void {
    if (this.handOn && copy !== null) return this.handOn({ message: text, text: copy });
    this.noticeCount += 1;
    this.notices = [...this.notices, { id: this.noticeCount, text, copy, undo }];
    this.emit();
  }

  /** The part a half-done action wrote can be taken back while it is the last step. */
  offersUndo(notice: Notice): boolean {
    return notice.undo === this.writes && !this.progress && !this.readOnly && this.workbook!.model.canUndo;
  }

  undoPart = (id: number): void => {
    const notice = this.notices.find((one) => one.id === id);
    if (!notice || !this.offersUndo(notice)) return;
    this.dismiss(id);
    this.undo();
  };

  /** The document of `workbook` is no longer the one of the session, or is being loaded anew. */
  reloading(workbook: Workbook): boolean {
    const { doc, phase, notice } = this.session.getSnapshot();
    // A lost right also reads the document anew; the right is what the person has to hear of.
    if (notice?.kind === 'accessLost') return false;
    return this.workbook !== workbook || doc !== workbook.doc || phase === 'loading' || phase === 'joining';
  }

  /** Why the rest of a dropped action was not written; null when the document went away. */
  private whyDropped(reason: Refusal | undefined, workbook: Workbook): string | null {
    if (reason) return REFUSAL_TEXT[reason];
    if (this.reloading(workbook)) return null;
    return this.mayWrite(workbook.doc) ? null : NO_LONGER_EDITABLE;
  }

  /** A field went away under the person's hands: what they typed is handed back, and the grid gets the focus. */
  fieldGone(sheetId: string, what: string, typed: string | null): void {
    if (typed !== null) this.notify(`The ${what} was not saved: ${this.whyGone(sheetId)}.`, typed);
    this.after.focusGrid = true;
    this.emit();
  }

  private whyGone(sheetId: string): string {
    if (this.handOn) return SCREEN_CLOSED;
    const raw = this.workbook?.model.raw;
    if (raw && !raw.order.includes(sheetId)) return 'its sheet was deleted';
    if (raw && !this.tabs.some((tab) => tab.id === sheetId)) return 'its sheet was hidden';
    const { editable, phase, notice } = this.session.getSnapshot();
    if (this.phone || notice?.kind === 'accessLost' || (!editable && phase === 'live')) return 'you can no longer edit';
    return !raw || phase === 'loading' || phase === 'joining' ? 'the document was reloaded' : 'another sheet was opened';
  }

  dismiss(id: number): void {
    this.notices = this.notices.filter((notice) => notice.id !== id);
    this.emit();
  }

  /**
   * Runs an action of the model and says what stopped it, near where the person acted. One that
   * stopped half-way is told as a notice, with Undo for its part unless it was a `step`
   * back or forward: that Undo would step further instead of reverting this one.
   */
  run(action: () => ActionReturn, place: Place, done?: (sheet?: string) => void, step?: 'undo' | 'redo'): void {
    if (this.progress) return this.say(STILL_WRITING, place);
    const workbook = this.workbook!;
    const before = this.writes;
    const end = (result: ActionResult) => {
      // The document was loaded anew: its progress, callout and tabs belong to later actions.
      const current = this.workbook === workbook;
      const wrote = current && this.writes !== before;
      if (current) this.progress = null;
      if ('done' in result) {
        if (current) done?.(result.sheet);
      } else if ('dropped' in result || wrote) {
        const why = 'dropped' in result ? this.whyDropped(result.reason, workbook) : stoppedBy(result);
        this.notify(partDone(why), null, wrote && !step ? this.writes : null);
      } else if (current) this.callout = { text: stoppedBy(result), place };
      else this.notify(stoppedBy(result));
      this.emit();
    };
    const failed = (error: unknown) => {
      console.error('A sheet action failed', error);
      if (!step || this.workbook !== workbook || this.writes !== before) return end({ dropped: true });
      this.progress = null;
      this.notify(STEP_FAILED[step]);
    };
    let result: ActionReturn;
    try {
      result = action();
    } catch (error) {
      return failed(error);
    }
    if (!(result instanceof Promise)) return end(result);
    this.progress = { done: 0, total: 0 };
    this.emit();
    void result.then(end, failed);
  }

  undo = (): void => this.step('undo');
  redo = (): void => this.step('redo');

  /** A step on another sheet opens that sheet. */
  private step(which: 'undo' | 'redo'): void {
    const model = this.workbook?.model;
    if (!model || this.readOnly || this.editing.edit) return;
    const changed = new Set<string>();
    const replay = (): ActionReturn => {
      const off = model.subscribe((changes, origin) => {
        if (origin === 'mine') for (const change of changes) if (change.kind !== 'book') changed.add(change.sheet);
      });
      const result = model[which]();
      if (result instanceof Promise) return result.finally(off);
      off();
      return result;
    };
    const show = () => {
      const other = this.tabs.find((tab) => changed.has(tab.id));
      if (changed.size > 0 && !changed.has(this.sheetId) && other) this.open(other.id);
      this.filters?.apply();
    };
    this.run(replay, 'cell', show, which);
  }

  private follow(changes: RawChange[], origin: 'mine' | 'other'): void {
    const before = this.tabs;
    if (!this.workbook) return;
    if (origin === 'mine') this.writes += 1;
    this.held = this.workbook.model.sheets();
    this.editing.documentChanged();
    const say = this.tabs.some((tab) => tab.id === this.sheetId) ? null : this.leave(before, origin);
    if (changes.some((change) => change.kind === 'sheet' || change.kind === 'book')) this.editing.structureChanged();
    say?.();
    this.emit();
  }

  /** The open sheet is gone or hidden: the next one opens. Answers what to say once the names are settled. */
  private leave(before: SheetTab[], origin: 'mine' | 'other'): (() => void) | null {
    const index = before.findIndex((tab) => tab.id === this.sheetId);
    const near = [...before.slice(index + 1), ...before.slice(0, Math.max(index, 0)).reverse()];
    const next = near.find((tab) => this.tabs.some((now) => now.id === tab.id)) ?? this.tabs[0];
    if (!next) return null;
    const gone = before[index];
    const hidden = this.workbook?.model.raw.order.includes(this.sheetId);
    this.editing.endComposition();
    this.sheetId = next.id;
    this.callout = null;
    if (origin !== 'other' || !gone) return null;
    return () => {
      const name = this.tabs.find((tab) => tab.id === next.id)?.name ?? next.name;
      this.notify(`“${gone.name}” was ${hidden ? 'hidden' : 'deleted'}. Now showing “${name}”.`);
    };
  }
}
