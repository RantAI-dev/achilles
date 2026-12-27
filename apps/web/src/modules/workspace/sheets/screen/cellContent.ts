/** A cell's content as a person types it, and what typed text is written as. */
import { editText } from '../calc/editText';
import { parseInput, toStoredText } from '../calc/parseInput';
import { isPlain } from '../calc/provisional';
import { scanFormula } from '../model/tokens';
import type { SheetModel, SheetView, StoredCell } from '../model/types';
import { closeFormula } from './closeFormula';
import type { SheetText } from './types';

export const FORMULAS_UNAVAILABLE = 'Formulas cannot be edited now';

const PROBLEMS = { syntax: 'This formula cannot be read', tooLong: 'This formula is too long' };

/** Enter and Escape of an input method are not the field's; Safari sends them after it, as code 229. */
export const ofComposition = (event: { nativeEvent: { isComposing: boolean }; keyCode: number }): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229;

export const isFormula = (stored: StoredCell | undefined): boolean => stored !== undefined && !isPlain(stored);

/** A stored formula as a person types it; null when the text functions cannot say. */
export function writtenFormula(text: SheetText, stored: string, sheetId: string): string | null {
  if (text.getSnapshot() !== 'ready') return null;
  const written = text.toA1(stored, sheetId);
  if (written !== stored) return written;
  // They hand the stored form back when they fail on it, and its ids are not to be shown.
  const scanned = scanFormula(stored);
  return 'tokens' in scanned && scanned.tokens.length === 0 ? stored : null;
}

/** What an edit of the cell opens with; null for a formula while formulas cannot be shown. */
export function contentOf(model: SheetModel, view: SheetView, row: number, col: number, text: SheetText): string | null {
  const stored = view.cellAt(row, col);
  if (stored === undefined) return '';
  if (isPlain(stored)) return editText(stored, view.styleAt(row, col)?.numFmt, model.raw.locale);
  return writtenFormula(text, typeof stored === 'object' ? stored.f : (stored as string), view.id);
}

export type Write =
  | { kind: 'problem'; problem: string }
  /** `numFmt`: a format the text brought, to be set together with the value. */
  | { kind: 'write'; value: StoredCell | null; numFmt?: string };

export function writeFor(
  model: SheetModel,
  view: SheetView,
  row: number,
  col: number,
  typed: string,
  text: SheetText,
  today: { year: number; month: number; day: number },
): Write {
  const numFmt = view.styleAt(row, col)?.numFmt;
  const parsed = parseInput(typed, { locale: model.raw.locale, numFmt, today });
  if (parsed.kind === 'empty') return { kind: 'write', value: null };
  if (parsed.kind === 'value') {
    const value = typeof parsed.value === 'string' ? toStoredText(parsed.value) : parsed.value;
    return { kind: 'write', value, numFmt: parsed.numFmt };
  }
  if (text.getSnapshot() !== 'ready') return { kind: 'problem', problem: FORMULAS_UNAVAILABLE };
  const stable = text.toStable(closeFormula(parsed.text), view.id);
  if ('error' in stable) return { kind: 'problem', problem: PROBLEMS[stable.error] };
  const before = view.cellAt(row, col);
  // An array formula keeps its area.
  return { kind: 'write', value: typeof before === 'object' ? { f: stable.ok, to: before.to } : stable.ok };
}
