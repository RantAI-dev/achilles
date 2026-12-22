import { useEffect, useRef, useState } from 'react';

/**
 * Whether the observed element has come near the viewport, within `rootMargin` of it (for
 * example '240px'), latched once true. Fail-open where no IntersectionObserver exists (tests,
 * SSR): near at once, so viewport-gated work still happens there.
 */
export function useNearViewport<T extends Element>(rootMargin: string) {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (near) return;
    const node = ref.current;
    if (!node) return;
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin },
    );
    watch.observe(node);
    return () => watch.disconnect();
  }, [near, rootMargin]);
  return { ref, near };
}
