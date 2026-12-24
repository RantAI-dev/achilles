import type { RigEvent } from '../types.ts';

/** The events up to a moment. A second of sound that reaches past it is cut there. */
export function upTo(events: readonly RigEvent[], by: number): RigEvent[] {
  return events.flatMap((e): RigEvent[] => {
    if (e.t > by) return [];
    if (e.k !== 'tone') return [e];
    const heard = Math.floor((by - e.t) / e.hop);
    return heard >= e.symbols.length ? [e] : heard > 0 ? [{ ...e, symbols: e.symbols.slice(0, heard) }] : [];
  });
}

/** The events of one case, read from the file of the stack as it grows. */
export function openLog(lines: () => string[], began: number, change?: (event: RigEvent) => RigEvent | null) {
  const events: RigEvent[] = [];
  let changed = 0;
  return {
    /** How many events were changed or dropped on purpose. */
    changed: () => changed,
    read(): readonly RigEvent[] {
      for (const line of lines()) {
        const event = JSON.parse(line) as RigEvent;
        // What the case before this one left behind.
        if (event.t < began) continue;
        const kept = change ? change(event) : event;
        if (kept !== event) changed++;
        if (kept) events.push(kept);
      }
      return events;
    },
  };
}

export type Log = ReturnType<typeof openLog>;
