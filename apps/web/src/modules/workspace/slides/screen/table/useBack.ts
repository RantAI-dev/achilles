// After a tool of the toolbar the keys go back to what was worked on. After Escape, and after a menu
// that only closes, they stay at its button, as menu buttons do.
import { useRef } from 'react';

export function useBack(home: () => HTMLElement | null) {
  const ran = useRef(false);
  return {
    /** For a panel that stays open on a press, which says so itself. */
    ran: () => void (ran.current = true),
    onOpenChange: (_open: boolean, { reason }: { reason: string }) => void (ran.current = reason === 'item-press'),
    finalFocus: () => (ran.current && home()) || true,
  };
}

export type Back = ReturnType<typeof useBack>;
