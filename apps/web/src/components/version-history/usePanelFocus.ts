import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Moves focus to the element marked `data-focus="key"` once the panel has drawn it: most targets
 * appear only with the change that asks for them.
 */
export function usePanelFocus() {
  const root = useRef<HTMLDivElement>(null);
  const [wanted, setWanted] = useState<{ key: string } | null>(null);
  useEffect(() => {
    if (wanted) root.current?.querySelector<HTMLElement>(`[data-focus="${wanted.key}"]`)?.focus();
  }, [wanted]);
  const focus = useCallback((key: string) => setWanted({ key }), []);
  return [root, focus] as const;
}
