import { decodeJsonCursor, encodeJsonCursor, NIL_UUID } from './handlers/chatShared';
import { parseUuid } from './http';
import { maxDayInMonth, type NotificationRecord } from './notificationsStore';

/**
 * List cursor for `/v1/notifications` (docs/notifications.md, W2-14 "Paging that survives a
 * bump"): v2 carries `sx`, the store bump counter when the page was issued, so a later page can
 * return rows that were bumped above the cursor. A v1 cursor keeps working as before.
 */
export interface NotificationCursor {
  v: 1 | 2;
  oa: string;
  id: string;
  /** Bump counter at page issue; set only on v2 cursors. */
  sx: number | null;
}

const CURSOR_KEYS = new Set(['v', 'oa', 'id', 'sx']);
export const MAX_MOVED_ROWS = 100;

function isPgTimestamp(raw: string): boolean {
  if (
    raw.length !== 27 ||
    raw[4] !== '-' ||
    raw[7] !== '-' ||
    raw[10] !== 'T' ||
    raw[13] !== ':' ||
    raw[16] !== ':' ||
    raw[19] !== '.' ||
    raw[26] !== 'Z'
  ) {
    return false;
  }
  const nums = [
    raw.slice(0, 4),
    raw.slice(5, 7),
    raw.slice(8, 10),
    raw.slice(11, 13),
    raw.slice(14, 16),
    raw.slice(17, 19),
    raw.slice(20, 26),
  ];
  if (nums.some((part) => !/^\d+$/.test(part))) return false;
  const [y, mo, d, h, mi, s] = nums.map((part) => Number.parseInt(part, 10));
  return (
    y >= 1 &&
    mo >= 1 &&
    mo <= 12 &&
    h <= 23 &&
    mi <= 59 &&
    s <= 59 &&
    d >= 1 &&
    d <= maxDayInMonth(y, mo)
  );
}

export function parseNotificationCursor(raw: string): NotificationCursor | null {
  const obj = decodeJsonCursor(raw);
  if (!obj) return null;
  for (const k of Object.keys(obj)) {
    if (!CURSOR_KEYS.has(k)) return null;
  }
  if (obj.v !== 1 && obj.v !== 2) return null;
  if (typeof obj.oa !== 'string' || !isPgTimestamp(obj.oa)) return null;
  if (typeof obj.id !== 'string') return null;
  const parsedId = parseUuid(obj.id);
  if (!parsedId || parsedId !== obj.id || parsedId === NIL_UUID) return null;
  if (obj.v === 1) {
    if ('sx' in obj) return null;
    return { v: 1, oa: obj.oa, id: parsedId, sx: null };
  }
  if (typeof obj.sx !== 'string' || !/^\d+$/.test(obj.sx)) return null;
  const sx = Number.parseInt(obj.sx, 10);
  if (!Number.isSafeInteger(sx)) return null;
  return { v: 2, oa: obj.oa, id: parsedId, sx };
}

export function compareRowsDesc(a: NotificationRecord, b: NotificationRecord): number {
  if (a.occurredAtUs !== b.occurredAtUs) {
    return a.occurredAtUs > b.occurredAtUs ? -1 : 1;
  }
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

export type NotificationPageResult =
  | { ok: true; rows: NotificationRecord[]; nextCursor: string | null }
  | { ok: false; error: 'too_many_moved' };

/**
 * One list page. With a v2 cursor, rows bumped at or after the page snapshot that now sit above
 * the cursor come first (newest first) and do not count toward `limit`; keyset rows follow.
 */
export function selectNotificationPage(
  rows: readonly NotificationRecord[],
  cursor: NotificationCursor | null,
  limit: number,
  bumpCounter: number
): NotificationPageResult {
  const sorted = [...rows].sort(compareRowsDesc);
  let moved: NotificationRecord[] = [];
  let rest = sorted;
  if (cursor !== null) {
    const below = (r: NotificationRecord) =>
      r.occurredAtUs < cursor.oa || (r.occurredAtUs === cursor.oa && r.id < cursor.id);
    rest = rest.filter(below);
    if (cursor.v === 2) {
      const sx = cursor.sx;
      const above = (r: NotificationRecord) =>
        r.occurredAtUs > cursor.oa || (r.occurredAtUs === cursor.oa && r.id > cursor.id);
      moved = sorted.filter(
        (r) => r.bumpSeq !== undefined && sx !== null && r.bumpSeq >= sx && above(r)
      );
      if (moved.length > MAX_MOVED_ROWS) return { ok: false, error: 'too_many_moved' };
    }
  }
  const keyset = rest.slice(0, limit);
  const hasMore = rest.length > limit;
  const anchor = keyset[keyset.length - 1];
  const nextCursor =
    hasMore && anchor
      ? encodeJsonCursor({ v: 2, oa: anchor.occurredAtUs, id: anchor.id, sx: String(bumpCounter) })
      : null;
  return { ok: true, rows: [...moved, ...keyset], nextCursor };
}
