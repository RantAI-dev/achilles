// Text functions that have failed for good, for tests of a screen that has none.
import type { SheetText } from '../../screen/types';

export function failedSheetText(): SheetText {
  return {
    getSnapshot: () => 'failed',
    subscribe: () => () => {},
    retry: () => {},
    canRetry: () => false,
    setStructure: () => {},
    filterCells: () => null,
    toStable: () => ({ error: 'syntax' }),
    toA1: (stored) => stored,
    retarget: (text, _sheet, caret) => ({ text, caret }),
  };
}
