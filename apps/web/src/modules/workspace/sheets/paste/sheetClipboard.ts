/** Copy, cut and paste of one open sheet editor. */
import type { Controller } from '../screen/controller';
import type { SheetClipboard } from '../screen/types';
import { putTable } from './clipData';
import { copyTable } from './copyTable';

const TOO_LARGE = 'This selection is too large to copy. Select less and try again.';

export function createSheetClipboard(): SheetClipboard {
  let controller: Controller | null = null;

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
    paste: () => {},
  };
}
