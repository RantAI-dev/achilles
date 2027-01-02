import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskActivityEntry, TaskComment } from '../../../types/achilles';

export type FeedEntry = { kind: 'history'; entry: TaskActivityEntry } | { kind: 'comment'; entry: TaskComment };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 24 * 60;

/** Minutes since midnight on the device clock: where "Just now" and "5m ago" count back from. */
export const clockMinutes = (now: Date = new Date()): number => now.getHours() * 60 + now.getMinutes();

/**
 * Minutes since the workspace's today began, read from the loose stamps work carries ("09:12",
 * "Today 09:12", "Yesterday", "Nov 30, 16:20", "2026-11-30", "5m ago", "Just now"). Null when the stamp
 * says nothing usable. Relative stamps count back from `nowMinutes`, the current time of today.
 */
export function feedMinutes(stamp: string, todayIso: string = WORKSPACE_TODAY_ISO, nowMinutes: number = clockMinutes()): number | null {
  const text = stamp.trim();
  const clock = (h: string, m: string) => Number(h) * 60 + Number(m);
  const [year, month, day] = todayIso.split('-').map(Number);
  const daysFromToday = (y: number, monthIndex: number, d: number) =>
    Math.round((Date.UTC(y, monthIndex, d) - Date.UTC(year, month - 1, day)) / 86_400_000);
  if (/^just now$/i.test(text)) return nowMinutes;
  let match = /^(?:Today\s+)?(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (match) return clock(match[1], match[2]);
  if (text === 'Today') return 0;
  match = /^Yesterday(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (match) return -DAY + (match[1] ? clock(match[1], match[2]) : 0);
  match = /^(\d+)\s*(m|h) ago$/.exec(text);
  if (match) return nowMinutes - Number(match[1]) * (match[2] === 'h' ? 60 : 1);
  match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(text);
  if (match) {
    return daysFromToday(Number(match[1]), Number(match[2]) - 1, Number(match[3])) * DAY + (match[4] ? clock(match[4], match[5]) : 0);
  }
  match = /^([A-Z][a-z]{2})\s+(\d{1,2})(?:,\s*(\d{1,2}):(\d{2}))?$/.exec(text);
  if (match && MONTHS.includes(match[1])) {
    const monthIndex = MONTHS.indexOf(match[1]);
    // A month after today's belongs to last year.
    const stampYear = monthIndex + 1 > month ? year - 1 : year;
    return daysFromToday(stampYear, monthIndex, Number(match[2])) * DAY + (match[3] ? clock(match[3], match[4]) : 0);
  }
  return null;
}

/** "Just now" on saved work: newer than any stamp with a time, older than what was done in this visit. */
const JUST_NOW = 1e9;

/**
 * When an entry made in this visit was made: its id carries the clock ("cmt-1767312000000-4-ab12").
 * Those come after everything saved, in the order they were made, whatever the stamp says.
 */
function madeAt(id: string): number | null {
  const match = /-(\d{13})-/.exec(id);
  return match ? 2 * JUST_NOW + Number(match[1]) : null;
}

/**
 * Keys for one list in its saved order, which is the order things happened: a key never goes back, so
 * a stamp that cannot be read, or one that reads earlier than the entry before it, stays after that entry.
 */
function keyed(rows: ReadonlyArray<{ id: string; timestamp: string }>, todayIso: string, nowMinutes: number): number[] {
  let last = Number.NEGATIVE_INFINITY;
  return rows.map(({ id, timestamp }) => {
    const minutes = madeAt(id) ?? (/^just now$/i.test(timestamp.trim()) ? JUST_NOW : feedMinutes(timestamp, todayIso, nowMinutes));
    if (minutes !== null && minutes > last) last = minutes;
    return last;
  });
}

/**
 * History and comments as one feed, oldest first. Each list keeps its saved order, so a new comment or
 * change is always last; the times only decide how the two lists interleave, history first on a tie.
 */
export function mergeActivity(
  log: readonly TaskActivityEntry[] = [],
  comments: readonly TaskComment[] = [],
  options: { todayIso?: string; nowMinutes?: number } = {},
): FeedEntry[] {
  const todayIso = options.todayIso ?? WORKSPACE_TODAY_ISO;
  const nowMinutes = options.nowMinutes ?? clockMinutes();
  const historyKeys = keyed(log, todayIso, nowMinutes);
  const commentKeys = keyed(comments, todayIso, nowMinutes);
  const feed: FeedEntry[] = [];
  let h = 0;
  let c = 0;
  while (h < log.length || c < comments.length) {
    if (c >= comments.length || (h < log.length && historyKeys[h] <= commentKeys[c])) {
      feed.push({ kind: 'history', entry: log[h] });
      h += 1;
    } else {
      feed.push({ kind: 'comment', entry: comments[c] });
      c += 1;
    }
  }
  return feed;
}
