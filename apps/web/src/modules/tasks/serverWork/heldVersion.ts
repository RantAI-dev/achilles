import { useCallback, useRef } from 'react';

interface Versioned {
  id: string;
  version: number;
}

/**
 * The versions of what the reader saw when a dialog or form opened. A read that lands afterwards
 * was not reviewed, so the save keeps naming these and the server refuses it. `retake` follows a
 * refusal: the next newer version of each row is taken once it shows.
 */
export function useVersionsAtOpen(open: boolean, rows: readonly Versioned[]) {
  const held = useRef(new Map<string, number>());
  const refused = useRef(new Map<string, number>());
  if (!open) {
    held.current.clear();
    refused.current.clear();
  } else {
    for (const row of rows) {
      const known = held.current.get(row.id);
      if (known === undefined || known === refused.current.get(row.id)) held.current.set(row.id, row.version);
    }
  }
  const versionOf = useCallback((row: Versioned) => held.current.get(row.id) ?? row.version, []);
  const retake = useCallback(() => {
    refused.current = new Map(held.current);
  }, []);
  return { versionOf, retake };
}

export function useVersionAtOpen(open: boolean, version: number, id = ''): [number, () => void] {
  const { versionOf, retake } = useVersionsAtOpen(open, [{ id, version }]);
  return [versionOf({ id, version }), retake];
}
