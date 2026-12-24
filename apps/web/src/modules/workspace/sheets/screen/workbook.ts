/** One document: its model, the changes it sends to the calculation and the sources its grid reads. */
import type * as Y from 'yjs';
import type { CalcChange, CalcClient, CalcState } from '../calc/types';
import { SheetMirror } from '../model/sheetMirror';
import { createSheetModel } from '../model/sheetModel';
import { scanFormula } from '../model/tokens';
import type { RawChange, SheetModel, SheetModelOptions } from '../model/types';
import { a1Formula } from './a1Formula';
import { bookOf, sheetOf, structureOf } from './calcState';
import { createSheetSource, type SheetSource } from './gridSource';
import type { SheetStructure } from './types';

export class Workbook {
  readonly model: SheetModel;
  private readonly sources = new Map<string, SheetSource>();
  /** The sheets of the workbook now, and all the calculation was ever given. */
  private present = new Set<string>();
  private readonly held = new Set<string>();
  /** For formulas read from the document alone, of which only the lines and the name are read. */
  private readonly mirrors = new Map<string, SheetMirror>();
  /** Nothing was written to the document yet, so the model reads the seed in its place. */
  private unseeded: boolean;
  private failed = false;
  private readonly off: (() => void)[];
  /** Whether a filter leaves a row out; the screen's filters say. */
  filtered: (sheetId: string, rowId: string) => boolean = () => false;

  constructor(
    readonly doc: Y.Doc,
    readonly calc: CalcClient,
    options: SheetModelOptions,
    private readonly formulaText?: (stored: string, sheetId: string) => string | null,
  ) {
    this.unseeded = doc.store.clients.size === 0;
    this.model = createSheetModel(doc, options);
    this.remember();
    this.off = [
      this.model.subscribe((changes, origin) => this.follow(changes, origin)),
      calc.subscribe((changed) => {
        for (const { sheet } of changed) this.sources.get(sheet)?.notify('cells');
        // A calculation that gave up posts no cells, and formula cells then read another way.
        const failed = calc.getSnapshot().status === 'failed';
        if (failed === this.failed) return;
        this.failed = failed;
        for (const source of this.sources.values()) source.notify('cells');
      }),
    ];
  }

  private get sheets() {
    const { raw } = this.model;
    return raw.order.flatMap((id) => {
      const sheet = raw.sheets.get(id);
      return sheet ? [[id, sheet] as const] : [];
    });
  }

  state(): CalcState {
    return { book: bookOf(this.model.raw), sheets: this.sheets.map(([id, sheet]) => [id, sheetOf(sheet)]) };
  }

  structure(): SheetStructure {
    return { book: bookOf(this.model.raw), sheets: this.sheets.map(([id, sheet]) => [id, structureOf(sheet)]) };
  }

  source(sheetId: string): SheetSource {
    let source = this.sources.get(sheetId);
    if (!source) {
      const { formulaText } = this;
      const written = formulaText && ((stored: string) => formulaText(stored, sheetId) ?? this.readFormula(stored, sheetId));
      const filtered = (rowId: string) => this.filtered(sheetId, rowId);
      this.sources.set(sheetId, (source = createSheetSource(this.model, this.calc, sheetId, written, filtered)));
    }
    return source;
  }

  /** A formula with addresses while the text functions cannot write it, never with its ids. */
  private readFormula(stored: string, sheetId: string): string {
    // Without its references marked the text cannot be told from its ids.
    if (!('tokens' in scanFormula(stored))) return '#REF!';
    try {
      return a1Formula(stored, sheetId, (id) => {
        const map = this.doc.getMap<Y.Map<unknown>>('sheets').get(id);
        if (!map || !this.model.raw.order.includes(id)) return null;
        let mirror = this.mirrors.get(id);
        if (!mirror) this.mirrors.set(id, (mirror = new SheetMirror(id, map, () => {})));
        return mirror;
      });
    } catch {
      return '';
    }
  }

  private remember(): void {
    this.present = new Set(this.model.raw.order);
    for (const id of this.present) this.held.add(id);
  }

  private follow(changes: RawChange[], origin: 'mine' | 'other'): void {
    if (changes.some(({ kind }) => kind === 'book' || kind === 'sheet')) this.mirrors.clear();
    const first = this.unseeded && origin === 'other';
    this.unseeded = false;
    // A sheet that comes back may differ from what the calculation kept of it.
    const back = this.model.raw.order.some((id) => !this.present.has(id) && this.held.has(id));
    if (first || back) {
      this.remember();
      this.calc.load();
    } else {
      this.calc.change(this.calcChanges(changes));
      this.remember();
    }
    for (const change of changes) {
      if (change.kind === 'book') for (const source of this.sources.values()) source.notify('cells');
      else this.sources.get(change.sheet)?.notify(change.kind === 'sheet' ? 'layout' : 'cells');
    }
  }

  private calcChanges(changes: RawChange[]): CalcChange[] {
    const { raw } = this.model;
    return changes.flatMap((change): CalcChange[] => {
      if (change.kind === 'book') return [{ kind: 'book', value: bookOf(raw) }];
      const sheet = raw.sheets.get(change.sheet);
      if (!sheet) return [];
      if (change.kind !== 'sheet') return [change];
      const structure: CalcChange = { kind: 'sheet', sheet: change.sheet, value: structureOf(sheet) };
      if (this.held.has(change.sheet)) return [structure];
      // One that joins is read whole by the model, so its cells come from here.
      return [
        structure,
        { kind: 'cells', sheet: change.sheet, set: [...sheet.cells] },
        { kind: 'cellStyles', sheet: change.sheet, set: [...sheet.cellStyles] },
      ];
    });
  }

  destroy(): void {
    for (const off of this.off) off();
    this.sources.clear();
    this.model.destroy();
  }
}
