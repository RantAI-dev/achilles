import { useEffect, useRef } from 'react';
import { registerStoreReset } from '../../store/resetRegistry';

// Live composer heights, one entry per mounted composer. The docked mobile toast clears the tallest
// one, so a reply bar, attachments or hints growing the composer move the toast with it.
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

/** Forgets every published composer height; resetAllStores also runs this on persona switch, demo reset, logout and a 401, so a stale height cannot offset the next session's toast dock. */
export function resetComposerHeights(): void {
  composerHeights.clear();
  publishComposerHeight();
}

registerStoreReset(resetComposerHeights);

/**
 * Returns a ref for the composer element and publishes its live height as `--composer-height` on
 * the document root, and on the nearest `[data-composer-scope]` panel too. The mobile toast dock (index.css) offsets by
 * `calc(var(--composer-height, 0px) + 16px)`, so pages without a composer get 16px. Removed on
 * unmount.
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
