// Stands in for the text functions until the module that has them is part of the app: formulas are
// then neither typed nor shown, and the editor says so.
import type { SheetText } from '../screen/types';

export function createSheetText(): SheetText {
  return {
    getSnapshot: () => 'failed',
    subscribe: () => () => {},
    retry: () => {},
    canRetry: () => false,
    setStructure: () => {},
    toStable: () => ({ error: 'syntax' }),
    toA1: (stored) => stored,
    retarget: (text, _sheet, caret) => ({ text, caret }),
  };
}
