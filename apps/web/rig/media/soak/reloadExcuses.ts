/** Which ends of the calm room a reload explains: those of the person who reloads, and not those of the room. */
import type { AskWindow } from './serverEnds.ts';
import type { SessionLine } from './sessions.ts';

const inWindow = (w: AskWindow, t: number): boolean => t >= w.from && t <= w.to;
const reloadsOf = (windows: readonly AskWindow[]) =>
  windows.filter((w) => w.room === 'calm' && w.who !== undefined).sort((a, b) => a.from - b.from);

/**
 * Who each participant of the calm room is. The looks of a person name their own id. One that joined during a
 * reload and that nobody else claims belongs to who was reloading.
 */
export function participantPeople(
  sessions: readonly SessionLine[],
  windows: readonly AskWindow[],
  joins: readonly { participant: string; t: number }[],
): Map<string, string> {
  const people = new Map<string, string>();
  for (const line of sessions) if (line.k === 'self' && line.me) people.set(line.me.sid, line.who);
  for (const window of reloadsOf(windows)) {
    for (const join of joins) {
      if (!people.has(join.participant) && inWindow(window, join.t)) people.set(join.participant, window.who!);
    }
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
 * in it. Those opened during it belong to it. An end that no reload window holds is not listed here.
 */
export function reloadParts<E>(ends: readonly CalmEnd<E>[], windows: readonly AskWindow[]): Map<E, ReloadPart> {
  const parts = new Map<E, ReloadPart>();
  const leaving = windows.filter((w) => w.room === 'calm' && w.who === undefined);
  for (const window of reloadsOf(windows)) {
    const inside = ends.filter((e) => !parts.has(e.end) && inWindow(window, e.t) && !leaving.some((w) => inWindow(w, e.t)));
    for (const e of inside) parts.set(e.end, 'reload');
    const older = inside.filter((e) => e.openedAt < window.from);
    if (older.length < 2) continue;
    const unworded = older.filter((e) => e.byServer && e.saidItLeaves !== true);
    const certain = unworded.filter((e) => e.saidItLeaves === false);
    if (certain.length > 1) for (const e of certain) parts.set(e.end, 'extra');
    else for (const e of unworded) parts.set(e.end, 'unclear');
  }
  return parts;
}
