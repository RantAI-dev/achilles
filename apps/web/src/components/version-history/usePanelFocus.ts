import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Moves focus to the element marked `data-focus="key"` once the panel has drawn it: most targets
 * appear only with the change that asks for them.
 */
export function usePanelFocus() {
  const root = useRef<HTMLDivElement>(null);
  const [wanted, setWanted] = useState<{ key: string } | null>(null);
  useEffect(() => {
    if (!wanted) return;
    const apply = () => root.current?.querySelector<HTMLElement>(`[data-focus="${wanted.key}"]`)?.focus();
    apply();
    // Base UI focuses the popup again a frame after the focused field is removed, so the target is set twice.
    const frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [wanted]);
  const focus = useCallback((key: string) => setWanted({ key }), []);
  return [root, focus] as const;
}
