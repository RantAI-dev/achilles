import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { TaskActivityEntry, TaskComment } from '../../../types/achilles';

export type FeedEntry = { kind: 'history'; entry: TaskActivityEntry } | { kind: 'comment'; entry: TaskComment };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = 24 * 60;

/**
 * Minutes since the workspace's today began, read from the loose stamps work carries ("09:12",
 * "Today 09:12", "Yesterday", "Nov 30, 16:20", "5m ago"). Null when the stamp says nothing usable.
 */
export function feedMinutes(stamp: string, todayIso: string = WORKSPACE_TODAY_ISO): number | null {
  const text = stamp.trim();
  const clock = (h: string, m: string) => Number(h) * 60 + Number(m);
  let match = /^(?:Today\s+)?(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (match) return clock(match[1], match[2]);
  if (text === 'Today') return 0;
  match = /^Yesterday(?:\s+(\d{1,2}):(\d{2}))?$/.exec(text);
  if (match) return -DAY + (match[1] ? clock(match[1], match[2]) : 0);
  match = /^(\d+)\s*(m|h) ago$/.exec(text);
  if (match) return DAY - Number(match[1]) * (match[2] === 'h' ? 60 : 1);
  match = /^([A-Z][a-z]{2})\s+(\d{1,2})(?:,\s*(\d{1,2}):(\d{2}))?$/.exec(text);
  if (match && MONTHS.includes(match[1])) {
    const [year, month, day] = todayIso.split('-').map(Number);
    const monthIndex = MONTHS.indexOf(match[1]);
    // A month after today's belongs to last year.
    const stampYear = monthIndex + 1 > month ? year - 1 : year;
    const days = Math.round((Date.UTC(stampYear, monthIndex, Number(match[2])) - Date.UTC(year, month - 1, day)) / 86_400_000);
    return days * DAY + (match[3] ? clock(match[3], match[4]) : 0);
  }
  return null;
}

/** Keys for one list: a stamp that cannot be read keeps the place after the entry before it. */
function keyed<T>(rows: readonly T[], stamp: (row: T) => string): Array<{ row: T; key: number; index: number }> {
  let last = Number.NEGATIVE_INFINITY;
  return rows.map((row, index) => {
    const minutes = feedMinutes(stamp(row));
    if (minutes !== null) last = minutes;
    return { row, key: last, index };
  });
}

/** History and comments as one feed, oldest first; on equal times history comes before the comment. */
export function mergeActivity(log: readonly TaskActivityEntry[] = [], comments: readonly TaskComment[] = []): FeedEntry[] {
  const history = keyed(log, (entry) => entry.timestamp).map((row) => ({ ...row, rank: 0, feed: { kind: 'history', entry: row.row } as FeedEntry }));
  const talk = keyed(comments, (entry) => entry.timestamp).map((row) => ({ ...row, rank: 1, feed: { kind: 'comment', entry: row.row } as FeedEntry }));
  return [...history, ...talk]
    .sort((a, b) => a.key - b.key || a.rank - b.rank || a.index - b.index)
    .map((row) => row.feed);
}
