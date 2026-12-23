/** Copy, cut and paste of one open sheet editor. */
import type { ClipTable } from '../clipboard/types';
import type { Controller } from '../screen/controller';
import type { SheetClipboard } from '../screen/types';
import { putTable } from './clipData';
import { copyTable } from './copyTable';
import type { PasteContext } from './pastedCell';
import { pasteTable } from './pasteTable';
import { readPaste } from './readPaste';
import { TOO_LARGE } from './words';

/** Where the cells of a copy of this document stand, or null for one of another document. */
function standsIn(c: Controller, table: ClipTable): PasteContext['stands'] {
  const { source } = table;
  const { raw } = c.workbook!.model;
  if (!source || source.document !== c.session.assetId || !raw.order.includes(source.sheet)) return null;
  const { sheet, area } = source;
  return (row, col) => ({ sheet, row: area.top + row - 1, col: area.left + col - 1 });
}

export function createSheetClipboard(): SheetClipboard {
  let controller: Controller | null = null;

  const put = (c: Controller, data: Pick<DataTransfer, 'getData'>, values: boolean) => {
    const found = readPaste(data);
    if (found) pasteTable(c, { ...found, values, stands: standsIn(c, found.table) });
  };

  /** Writes the selection into the event's clipboard. */
  const take = (event: ClipboardEvent, cut: boolean) => {
    const c = controller;
    if (!c?.workbook || !event.clipboardData) return;
    // Also when refused: the textarea has nothing of its own to put there.
    event.preventDefault();
    const copied = copyTable(c, cut);
    if (!copied || !putTable(event.clipboardData, copied.table)) c.say(TOO_LARGE, 'cell');
  };

  return {
    open(opened) {
      controller = opened;
      return () => {
        controller = null;
      };
    },
    copy: (event) => take(event, false),
    cut: (event) => take(event, true),
    paste(event) {
      const c = controller;
      if (!c?.workbook || !event.clipboardData) return;
      event.preventDefault();
      put(c, event.clipboardData, false);
    },
  };
}
