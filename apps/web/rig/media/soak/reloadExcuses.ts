/** Which ends of the calm room a reload explains: those of the person who reloads, and not those of the room. */
import type { AskWindow } from './serverEnds.ts';
import type { SessionLine } from './sessions.ts';

const inWindow = (w: AskWindow, t: number): boolean => t >= w.from && t <= w.to;
const reloadsOf = (windows: readonly AskWindow[]) =>
  windows.filter((w) => w.room === 'calm' && w.who !== undefined).sort((a, b) => a.from - b.from);

/**
 * Who each participant of the calm room is. The looks of a person name their own id. One that no look names
 * belongs to who was reloading only when nobody else joined during that reload.
 */
export function participantPeople(
  sessions: readonly SessionLine[],
  windows: readonly AskWindow[],
  joins: readonly { participant: string; t: number }[],
): Map<string, string> {
  const people = new Map<string, string>();
  for (const line of sessions) if (line.k === 'self' && line.me) people.set(line.me.sid, line.who);
  for (const window of reloadsOf(windows)) {
    const joined = new Set(joins.filter((join) => inWindow(window, join.t)).map((join) => join.participant));
    const [only] = joined;
    if (joined.size === 1 && !people.has(only!)) people.set(only!, window.who!);
  }
  return people;
}

export interface CalmEnd<E> {
  end: E;
  openedAt: number;
  t: number;
  byServer: boolean;
  saidItLeaves: boolean | null;
}

/** `reload` is explained by it, `extra` is an end too many, and `unclear` can not be told apart. */
export type ReloadPart = 'reload' | 'extra' | 'unclear';

/**
 * In `ends.log` the three share one address. So of the connections that were open before a reload, one may end
 * in it. One opened during it belongs to it only when no other was opened then, whether that other ended or is
 * among `stillOpen`, the opening times of those. An end that no reload window holds is not listed here.
 */
export function reloadParts<E>(
  ends: readonly CalmEnd<E>[],
  windows: readonly AskWindow[],
  stillOpen: readonly number[],
): Map<E, ReloadPart> {
  const parts = new Map<E, ReloadPart>();
  const leaving = windows.filter((w) => w.room === 'calm' && w.who === undefined);
  for (const window of reloadsOf(windows)) {
    const inside = ends.filter((e) => !parts.has(e.end) && inWindow(window, e.t) && !leaving.some((w) => inWindow(w, e.t)));
    for (const e of inside) parts.set(e.end, 'reload');
    const opened = [...ends.map((e) => e.openedAt), ...stillOpen].filter((at) => inWindow(window, at));
    if (opened.length > 1) {
      for (const e of inside) {
        if (e.openedAt >= window.from && e.byServer && e.saidItLeaves !== true) parts.set(e.end, 'unclear');
      }
    }
    const older = inside.filter((e) => e.openedAt < window.from);
    if (older.length < 2) continue;
    const unworded = older.filter((e) => e.byServer && e.saidItLeaves !== true);
    const certain = unworded.filter((e) => e.saidItLeaves === false);
    if (certain.length > 1) for (const e of certain) parts.set(e.end, 'extra');
    else for (const e of unworded) parts.set(e.end, 'unclear');
  }
  return parts;
}
