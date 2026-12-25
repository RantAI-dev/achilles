/** Who was reloading when, and who was away, as the acts of the calm room tell it. */
import type { Act } from './types.ts';

export interface ReloadSpan {
  who: string;
  start: number;
  end: number;
  /** Only the signalling was lost. The person stayed in the room. */
  comesBack: boolean;
  /** The page did not come back from any try. */
  failed: boolean;
}

/** A reload that never says how it ended stays open until `openEnd`. */
export function reloadSpans(acts: readonly Act[], openEnd: number): ReloadSpan[] {
  const open = new Map<string, { start: number; comesBack: boolean }>();
  const spans: ReloadSpan[] = [];
  for (const a of [...acts].sort((x, y) => x.t - y.t)) {
    if (!a.who) continue;
    if (a.kind === 'calm-reload-start') {
      open.set(a.who, { start: a.t, comesBack: a.detail?.comesBack === true });
    } else if (a.kind === 'calm-reload-end' || a.kind === 'calm-reload-failed') {
      const begun = open.get(a.who);
      if (!begun) continue;
      spans.push({ who: a.who, ...begun, end: a.t, failed: a.kind === 'calm-reload-failed' });
      open.delete(a.who);
    }
  }
  for (const [who, begun] of open) spans.push({ who, ...begun, end: openEnd, failed: false });
  return spans;
}

/** When a person was out of the room: during a new page, and after a failed one until a later one works. */
export function absences(spans: readonly ReloadSpan[]): { who: string; start: number; end: number }[] {
  return spans
    .filter((s) => !s.comesBack)
    .map((s) => {
      if (!s.failed) return { who: s.who, start: s.start, end: s.end };
      const worked = spans.find((n) => n.who === s.who && !n.failed && n.start >= s.end);
      return { who: s.who, start: s.start, end: worked?.end ?? Infinity };
    });
}

/** Errors of a reload that no later success of the same reload takes back. */
export function lostReloads(acts: readonly Act[]): Act[] {
  const sorted = [...acts].sort((a, b) => a.t - b.t);
  return sorted.filter((error, i) => {
    if (error.kind !== 'calm-error') return false;
    for (const later of sorted.slice(i + 1)) {
      if (later.who !== error.who) continue;
      if (later.kind === 'calm-reload-start') return true;
      // A person who only lost the signalling gets the end act in any case.
      if (later.kind === 'calm-reload-end') return isComesBack(sorted, error);
    }
    return true;
  });
}

const isComesBack = (sorted: readonly Act[], error: Act): boolean =>
  sorted.filter((a) => a.kind === 'calm-reload-start' && a.who === error.who && a.t <= error.t).at(-1)?.detail?.comesBack === true;
