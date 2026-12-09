import { useCallback, useEffect, useState } from 'react';

export interface ElementSize {
  width: number;
  height: number;
}

/**
 * The content box of one element, kept current with ResizeObserver. Attach the returned `ref` to
 * the element. Without ResizeObserver (old browsers, some test environments) the size stays 0 x 0,
 * which the layout math treats as "unknown".
 */
export function useElementSize<T extends HTMLElement = HTMLDivElement>(): {
  ref: (node: T | null) => void;
  size: ElementSize;
} {
  const [node, setNode] = useState<T | null>(null);
  const [size, setSize] = useState<ElementSize>({ width: 0, height: 0 });

  useEffect(() => {
    if (!node) return;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      setSize((prev) =>
        prev.width === rect.width && prev.height === rect.height ? prev : { width: rect.width, height: rect.height }
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  const ref = useCallback((next: T | null) => setNode(next), []);
  return { ref, size };
}
