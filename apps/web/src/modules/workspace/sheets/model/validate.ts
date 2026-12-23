// What the server takes as a cell content, checked before the write.
import { MAX_TEXT_UTF16 } from './limits';
import { isId, scanFormula } from './tokens';
import type { Refusal, StoredCell } from './types';

export function formulaRefusal(formula: string): Refusal | null {
  const scanned = scanFormula(formula);
  return 'error' in scanned ? scanned.error : null;
}

/** Why a content may not be stored. An empty string is not one: it clears the cell. */
export function cellRefusal(value: StoredCell): Refusal | null {
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'value';
  if (typeof value === 'boolean') return null;
  if (typeof value === 'string') {
    if (value.startsWith('=')) return formulaRefusal(value);
    return (value.startsWith("'") ? value.length - 1 : value.length) > MAX_TEXT_UTF16 ? 'textLength' : null;
  }
  const keys = Object.keys(value);
  const [row, col, more] = typeof value.to === 'string' ? value.to.split(':') : [];
  if (keys.length !== 2 || typeof value.f !== 'string' || more !== undefined || !isId(row ?? '') || !isId(col ?? '')) {
    return 'value';
  }
  return formulaRefusal(value.f);
}
