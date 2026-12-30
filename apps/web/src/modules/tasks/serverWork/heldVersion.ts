import { useCallback, useReducer, useRef } from 'react';

interface Versioned {
  id: string;
  version: number;
}

/**
 * The versions of what the reader saw when a dialog or form opened. A read that lands afterwards
 * was not reviewed, so the save keeps naming these and the server refuses it. `retake` follows a
 * refusal: once `refresh` settles, every row is held again at what that read returned. Without an
 * argument, the caller has already awaited the read. Await the result before inviting a retry.
 */
export function useVersionsAtOpen(open: boolean, rows: readonly Versioned[]) {
  const held = useRef(new Map<string, number>());
  const opening = useRef(0);
  const due = useRef(false);
  const [, render] = useReducer((count: number) => count + 1, 0);
  if (!open || due.current) {
    held.current.clear();
    due.current = false;
  }
  if (!open) opening.current += 1;
  else {
    for (const row of rows) {
      if (!held.current.has(row.id)) held.current.set(row.id, row.version);
    }
  }
  const versionOf = useCallback((row: Versioned) => held.current.get(row.id) ?? row.version, []);
  const retake = useCallback((refresh: Promise<unknown> = Promise.resolve()) => {
    const refused = opening.current;
    // One task later, so the query cache has told its readers before this render takes the rows.
    return refresh.finally(() => new Promise<void>((done) => setTimeout(() => {
      if (opening.current === refused) {
        due.current = true;
        render();
      }
      done();
    })));
  }, []);
  return { versionOf, retake };
}

export function useVersionAtOpen(open: boolean, version: number, id = ''): [number, (refresh?: Promise<unknown>) => Promise<unknown>] {
  const { versionOf, retake } = useVersionsAtOpen(open, [{ id, version }]);
  return [versionOf({ id, version }), retake];
}
