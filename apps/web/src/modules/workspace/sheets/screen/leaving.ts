/** An editor that goes away: its open edit is written, and what cannot be is handed on. */
import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { askBeforeUnload } from '../../../../lib/docSync/leaveGuard';
import type { Controller } from './controller';
import { partDone, STILL_WRITING } from './refusalText';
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
  // The model goes with the screen, so the rest of a large change is never written.
  if (controller.progress) hand({ message: partDone(SCREEN_CLOSED), text: '' });
  const { editing } = controller;
  if (editing.composing) editing.drop(SCREEN_CLOSED);
  else if (!writeOpenEdit(controller)) {
    const problem = editing.edit?.problem;
    // Nothing is left to wait for on a screen that is gone.
    const reason = !problem || problem === STILL_WRITING ? SCREEN_CLOSED : problem;
    editing.drop(reason[0].toLowerCase() + reason.slice(1));
  }
  for (const notice of controller.notices) {
    if (notice.copy !== null) hand({ message: notice.text, text: notice.copy });
  }
  controller.notices = controller.notices.filter((notice) => notice.copy === null);
}

/** Has the browser ask before the page closes, while closing it would cut a large change short. */
function askWhileWriting(controller: Controller): () => void {
  // Its own function: the document sessions add theirs to the same window, and take it off again.
  const ask = (event: BeforeUnloadEvent) => askBeforeUnload(event);
  let asking = false;
  const off = controller.signal.subscribe(() => {
    const writing = controller.progress !== null;
    if (writing === asking) return;
    asking = writing;
    // A listener that stays keeps the page out of the back/forward cache.
    window[writing ? 'addEventListener' : 'removeEventListener']('beforeunload', ask);
  });
  return () => {
    off();
    window.removeEventListener('beforeunload', ask);
  };
}

function pageHidden(controller: Controller): void {
  if (controller.editing.edit) writeOpenEdit(controller);
  // The page's timers may not run again, so what waits for one is stored now.
  controller.session.storeUnsent();
}

export function useLeaving(controller: Controller, handle: Ref<SheetLeave> | undefined, onLost: ((lost: LostText) => void) | undefined): void {
  const lost = useRef(onLost);
  lost.current = onLost;
  useImperativeHandle(
    handle,
    () => ({ write: () => writeOpenEdit(controller), sheetId: () => controller.sheetId, writing: () => controller.progress !== null }),
    [controller],
  );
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
    const stopAsking = askWhileWriting(controller);
    return () => {
      stopAsking();
      window.removeEventListener('pagehide', hidden);
      window.removeEventListener('pageshow', shown);
      shown();
      close(controller, (told) => lost.current?.(told));
    };
  }, [controller]);
}
