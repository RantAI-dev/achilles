/** An editor that goes away: its open edit is written, and what cannot be is handed on. */
import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import type { Controller } from './controller';
import type { LostText, SheetLeave } from './types';

export const SCREEN_CLOSED = 'the screen was closed';

/** False when the open edit cannot be written: it stays, with its reason at its cell. */
function writeOpenEdit(controller: Controller): boolean {
  const { editing } = controller;
  if (!editing.edit) return true;
  if (editing.composing) return false;
  // Without the right to write, the text is offered instead.
  editing.sessionChanged();
  const { edit } = editing;
  if (!edit || editing.commit()) return true;
  controller.open(edit.sheet);
  return false;
}

/** Nothing told on the screen is seen any more. */
function close(controller: Controller, hand: (lost: LostText) => void): void {
  controller.handOn = hand;
  const { editing } = controller;
  if (editing.composing) editing.drop(SCREEN_CLOSED);
  else if (!writeOpenEdit(controller)) {
    const reason = editing.edit?.problem ?? SCREEN_CLOSED;
    editing.drop(reason[0].toLowerCase() + reason.slice(1));
  }
  for (const notice of controller.notices) {
    if (notice.copy !== null) hand({ message: notice.text, text: notice.copy });
  }
  controller.notices = controller.notices.filter((notice) => notice.copy === null);
}

function pageHidden(controller: Controller): void {
  if (!controller.editing.edit || !writeOpenEdit(controller)) return;
  // The session puts unsent text in the tab's store when the page turns hidden. A tab that was
  // hidden before says so no second time, and its timers may not run again.
  if (document.visibilityState === 'hidden') document.dispatchEvent(new Event('visibilitychange'));
}

export function useLeaving(controller: Controller, handle: Ref<SheetLeave> | undefined, onLost: ((lost: LostText) => void) | undefined): void {
  const lost = useRef(onLost);
  lost.current = onLost;
  useImperativeHandle(handle, () => ({ write: () => writeOpenEdit(controller) }), [controller]);
  useLayoutEffect(() => {
    // Strict mode closes and opens again at once.
    controller.handOn = null;
    const hidden = () => {
      // Never under an input method: its composition is waited for.
      if (controller.editing.composing) window.addEventListener('compositionend', hidden, { once: true });
      else pageHidden(controller);
    };
    const shown = () => window.removeEventListener('compositionend', hidden);
    window.addEventListener('pagehide', hidden);
    window.addEventListener('pageshow', shown);
    return () => {
      window.removeEventListener('pagehide', hidden);
      window.removeEventListener('pageshow', shown);
      shown();
      close(controller, (told) => lost.current?.(told));
    };
  }, [controller]);
}
