import { useEffect, useRef } from 'react';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { setTaskPageOpen } from './taskPageState';

/**
 * A task open on a phone is a full page over the module: the shell hides its title bar and tab bar,
 * browser back closes it, and focus returns to what opened it. Lives in the module, not the page:
 * the page remounts per task, and each "Blocked by" tap would leave another history entry.
 *
 * Returns the props of the module's root, which is out of reach meanwhile. Not `<main>` or the app
 * root: toasts and calls live there and stay usable over the page.
 */
export function usePhoneTaskPage(open: boolean, onClose: () => void) {
  useEffect(() => setTaskPageOpen(open), [open]);
  useEffect(() => () => setTaskPageOpen(false), []);
  usePhoneBack(open, onClose);

  const root = useRef<HTMLDivElement>(null);
  // Safari does not focus a tapped button, so the last tap is remembered instead of the last focus.
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open && (!document.activeElement || document.activeElement === document.body)) {
      // The row is gone when the task left this view, such as one marked done.
      (opener.current?.isConnected ? opener.current : root.current)?.focus({ preventScroll: true });
    }
    wasOpen.current = open;
  }, [open]);

  return {
    ref: root,
    tabIndex: -1,
    inert: open,
    onClickCapture: (e: React.MouseEvent) => {
      const target = e.target as Element;
      // React passes on taps inside the page and dialogs too, though they are portals elsewhere.
      if (!e.currentTarget.contains(target)) return;
      opener.current =
        target.closest<HTMLElement>('button') ?? target.closest('tr')?.querySelector<HTMLElement>('button:not([role="checkbox"])') ?? null;
    },
  };
}
