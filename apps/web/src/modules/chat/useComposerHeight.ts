import { useEffect, useRef } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

// Live composer heights, one entry per mounted composer. On a phone the timeline keeps the tallest
// clear at its end (phoneRoom.ts), so a reply bar, attachments or hints never cover the last message.
const composerHeights = new Map<object, number>();

function publishComposerHeight(): void {
  // test/preload.mjs runs resetAllStores after plain *.test.ts files too, where there is no document.
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (composerHeights.size === 0) {
    root.style.removeProperty('--composer-height');
    return;
  }
  root.style.setProperty('--composer-height', `${Math.max(...composerHeights.values())}px`);
}

/** Forgets every published composer height; resetAllStores also runs this on persona switch, demo reset, logout and a 401, so a stale height cannot pad the next session's timeline. */
export function resetComposerHeights(): void {
  composerHeights.clear();
  publishComposerHeight();
}

registerStoreReset(resetComposerHeights);

/**
 * Returns a ref for the composer element and publishes its live height as `--composer-height` on
 * the document root, and on the nearest `[data-composer-scope]` panel too, where the phone timeline
 * pads by it (PHONE_COMPOSER_CLEAR). Removed on unmount.
 */
export function useComposerHeight<T extends HTMLElement = HTMLFormElement>() {
  const ref = useRef<T>(null);
  const token = useRef({});

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const key = token.current;
    // The panel this composer belongs to (a room, a thread) reads its own height from this property, so a
    // long draft in one does not move the end of the other. Without one, the document's value is all there is.
    const scope = el.closest<HTMLElement>('[data-composer-scope]');
    const publish = () => {
      const height = Math.round(el.getBoundingClientRect().height);
      composerHeights.set(key, height);
      publishComposerHeight();
      scope?.style.setProperty('--composer-height', `${height}px`);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => {
      observer.disconnect();
      composerHeights.delete(key);
      publishComposerHeight();
      scope?.style.removeProperty('--composer-height');
    };
  }, []);

  return ref;
}
