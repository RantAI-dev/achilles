/** Copy, cut and paste of one open sheet editor. */
import { OWN_TYPE } from '../clipboard/clipboard';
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
import { isPasteValues, keysOf, readSystem, useKeys, type Command } from './system';
import { CALLED_OFF, CHANGED, ONCE, READ_ONLY, TOO_LARGE } from './words';

/** Where the cells of a copy of this document stand, or null for one of another document. */
function standsIn(c: Controller, table: ClipTable): PasteContext['stands'] {
  const { source } = table;
  const { raw } = c.workbook!.model;
  if (!source || source.document !== c.session.assetId || !raw.order.includes(source.sheet)) return null;
  const { sheet, area } = source;
  return (row, col) => ({ sheet, row: area.top + row - 1, col: area.left + col - 1 });
}

/** A browser that pastes on Ctrl+Shift+V does so at once; after this long it is not going to. */
const NO_PASTE_AFTER = 100;

export function createSheetClipboard(): SheetClipboard {
  let controller: Controller | null = null;
  /** The copy or cut made here last: what tells a paste of our own cut from another. */
  let last: { id: string; table: ClipTable; cut: Cut | null } | null = null;

  const forget = (next: typeof last) => {
    last?.cut?.end();
    last = next;
  };

  /** Set by Ctrl+Shift+V until the paste it stands for has come. */
  let waiting: ReturnType<typeof setTimeout> | undefined;
  /** Whether the copy or cut command reached us. */
  let heard = false;

  const stopWaiting = (): boolean => {
    const was = waiting !== undefined;
    clearTimeout(waiting);
    waiting = undefined;
    return was;
  };

  const put = (c: Controller, data: Pick<DataTransfer, 'getData'>, values: boolean) => {
    // A read without a key press gives the HTML of our copy but not its own type.
    const marked = !data.getData(OWN_TYPE) && last && markedCopy(data.getData('text/html')) === last.id;
    const found = marked ? { table: last!.table, origin: 'own' as const } : readPaste(data);
    if (!found) return;
    const { source } = found.table;
    if (source?.copyId !== last?.id) last?.cut?.end();
    const incoming = { ...found, values, stands: standsIn(c, found.table) };
    const cut = source && source.copyId === last?.id && source.document === c.session.assetId ? last.cut : null;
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

  const refuse = (what: 'cut' | 'paste') => {
    stopWaiting();
    controller?.say(READ_ONLY[what], 'cell');
  };

  /** A paste without the keys, from what the page may read itself. */
  const fromSystem = async (values: boolean) => {
    const c = controller;
    if (!c?.workbook) return;
    const sheet = c.sheetId;
    const data = await readSystem();
    // The editor may have closed or moved on while the browser asked.
    if (controller !== c || !c.workbook || c.sheetId !== sheet || c.editing.edit) return;
    if (!data) return c.say(useKeys(values ? 'values' : 'paste'), 'cell');
    if (c.readOnly) return refuse('paste');
    put(c, data, values);
  };

  /** The browser's own copy or cut, which fires the event the keys fire. */
  const command = (kind: 'copy' | 'cut') => {
    const c = controller;
    if (!c) return;
    c.grid?.focus();
    heard = false;
    if (!document.execCommand?.(kind) || !heard) c.say(useKeys(kind), 'cell');
  };

  const entry = (label: string, keys: Command, run: () => void) => ({ label, keys: keysOf(keys), run });

  /** Writes the selection into the event's clipboard. */
  const take = (event: ClipboardEvent, cut: boolean) => {
    const c = controller;
    if (!c?.workbook || !event.clipboardData) return;
    // Also when refused: the textarea has nothing of its own to put there.
    event.preventDefault();
    heard = true;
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
        stopWaiting();
        forget(null);
        controller = null;
      };
    },
    copy: (event) => take(event, false),
    cut: (event) => take(event, true),
    marked: () => last?.cut?.outline() ?? null,
    keyDown(event) {
      if (event.key === 'Escape') last?.cut?.end();
      if (!isPasteValues(event)) return;
      stopWaiting();
      // Some browsers have no paste for these keys.
      waiting = setTimeout(() => {
        waiting = undefined;
        void fromSystem(true);
      }, NO_PASTE_AFTER);
    },
    refused: refuse,
    menu: () => [
      entry('Cut', 'cut', () => command('cut')),
      entry('Copy', 'copy', () => command('copy')),
      entry('Paste', 'paste', () => void fromSystem(false)),
      entry('Paste values only', 'values', () => void fromSystem(true)),
    ],
    paste(event) {
      const c = controller;
      const values = stopWaiting();
      if (!c?.workbook || !event.clipboardData) return;
      event.preventDefault();
      put(c, event.clipboardData, values);
    },
  };
}
