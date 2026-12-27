import { useEffect, type RefObject } from 'react';

/**
 * Brings the focus back to `root` when the element inside it that had it is taken away, as an undone step
 * or another editor does with a box. Left on the page, no key would reach the screen any more.
 */
export function useKeepFocus(root: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    // The node's own events: a dialog in a portal is not part of the screen.
    let last: Node | null = null;
    const took = (event: Event) => void (last = event.target as Node);
    // Watched in the DOM: a part of the screen can redraw without the screen doing so.
    const watch = new MutationObserver(() => {
      if (last && !last.isConnected && document.activeElement === document.body) node.focus({ preventScroll: true });
    });
    node.addEventListener('focusin', took);
    watch.observe(node, { childList: true, subtree: true });
    return () => {
      node.removeEventListener('focusin', took);
      watch.disconnect();
    };
  }, [root]);
}
