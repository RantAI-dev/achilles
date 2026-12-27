import { useCallback, useEffect, useState } from 'react';

/**
 * Whether the observed element has come near the viewport, within `rootMargin` of it (for
 * example '240px'), latched once true. Fail-open where no IntersectionObserver exists (tests,
 * SSR): near at once, so viewport-gated work still happens there. Uses a callback ref so an
 * element that mounts on a later render is still observed.
 */
export function useNearViewport<T extends Element>(rootMargin: string) {
  const [node, setNode] = useState<T | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  const ref = useCallback((el: T | null) => {
    setNode(el);
  }, []);

  useEffect(() => {
    if (near || !node) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin },
    );
    watch.observe(node);
    return () => watch.disconnect();
  }, [near, node, rootMargin]);

  return { ref, near };
}
