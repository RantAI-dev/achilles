/** A menu, popover or dialog of the toolbar. Closed, the focus is on the grid again. */
import { useRef } from 'react';
import type { Controller } from '../controller';
import { useForSheet } from '../useForSheet';

export function useToolbarPopup(controller: Controller) {
  const [held, setHeld] = useForSheet<true>(controller);
  const toGrid = useRef(false);
  const close = () => {
    toGrid.current = true;
    setHeld(null);
  };
  return {
    open: held !== null,
    close,
    onOpenChange(next: boolean, details?: { reason?: string }) {
      // A press or a Tab elsewhere has put the focus where the person wants it.
      toGrid.current = !next && details?.reason !== 'outside-press' && details?.reason !== 'focus-out';
      setHeld(next ? true : null);
    },
    onOpenChangeComplete(next: boolean) {
      if (!next && toGrid.current) controller.grid?.focus();
    },
  };
}
