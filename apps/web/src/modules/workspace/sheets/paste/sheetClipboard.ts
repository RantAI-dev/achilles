/** Copy, cut and paste of one open sheet editor. */
import { markedCopy, putTable } from './clipData';
import type { ClipTable } from '../clipboard/types';
import type { Controller } from '../screen/controller';
import type { SheetClipboard } from '../screen/types';
import { copyTable } from './copyTable';
import { holdCut, type Cut } from './cutMark';
import { moveCut } from './moveCut';
import type { PasteContext } from './pastedCell';
import { pasteTable } from './pasteTable';
import { readPaste } from './readPaste';
import { CALLED_OFF, CHANGED, ONCE, TOO_LARGE } from './words';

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
  /** The copy or cut made here last: what tells a paste of our own cut from another. */
  let last: { id: string; table: ClipTable; cut: Cut | null } | null = null;

  const forget = (next: typeof last) => {
    last?.cut?.end();
    last = next;
  };

  const put = (c: Controller, data: Pick<DataTransfer, 'getData'>, values: boolean) => {
    const found = readPaste(data);
    if (!found) return;
    const { source } = found.table;
    const own = last && source?.copyId === last.id && source.document === c.session.assetId;
    if (!own && markedCopy(data.getData('text/html')) !== last?.id) last?.cut?.end();
    const incoming = { ...found, values, stands: standsIn(c, found.table) };
    const cut = own ? last!.cut : null;
    if (!cut || values) return pasteTable(c, incoming);
    if (cut.spent) return c.say(ONCE, 'cell');
    const from = cut.intact();
    if (from && cut.marked) {
      if (moveCut(c, last!.table, cut.sheet, from)) cut.spend();
      return;
    }
    cut.end();
    pasteTable(c, incoming, from ? CALLED_OFF : CHANGED);
  };

  /** Writes the selection into the event's clipboard. */
  const take = (event: ClipboardEvent, cut: boolean) => {
    const c = controller;
    if (!c?.workbook || !event.clipboardData) return;
    // Also when refused: the textarea has nothing of its own to put there.
    event.preventDefault();
    const copied = copyTable(c, cut);
    if (!copied || !putTable(event.clipboardData, copied.table)) return c.say(TOO_LARGE, 'cell');
    const { table, ids } = copied;
    // Reading only, a cut is a copy.
    forget({ id: table.source!.copyId, table, cut: cut && !c.readOnly ? holdCut(c, table.source!.sheet, ids) : null });
    c.emit();
  };

  return {
    open(opened) {
      controller = opened;
      return () => {
        forget(null);
        controller = null;
      };
    },
    copy: (event) => take(event, false),
    cut: (event) => take(event, true),
    marked: () => last?.cut?.outline() ?? null,
    keyDown(event) {
      if (event.key === 'Escape') last?.cut?.end();
    },
    paste(event) {
      const c = controller;
      if (!c?.workbook || !event.clipboardData) return;
      event.preventDefault();
      put(c, event.clipboardData, false);
    },
  };
}
