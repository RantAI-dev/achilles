import type { NotificationView } from '../../components/notifications/types';
import { formatDayHeader, toIsoDate } from '../schedule';

export interface NotificationDayGroup {
  key: string;
  label: string;
  items: NotificationView[];
}

function formatDayLabel(
  dayDate: Date,
  key: string,
  now: Date,
  todayKey: string,
  yesterdayKey: string
): string {
  if (key === todayKey) return 'Today';
  if (key === yesterdayKey) return 'Yesterday';
  // Built from parts, not Intl: ICU versions differ on the comma after the weekday.
  const { weekdayShort, dayNumber, monthShort } = formatDayHeader(key);
  const base = `${weekdayShort}, ${dayNumber} ${monthShort}`;
  return dayDate.getFullYear() !== now.getFullYear()
    ? `${base}, ${dayDate.getFullYear()}`
    : base;
}

function compareItemsDescending(a: NotificationView, b: NotificationView): number {
  const aMs = Date.parse(a.occurredAt);
  const bMs = Date.parse(b.occurredAt);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  if (a.occurredAt !== b.occurredAt) {
    return b.occurredAt > a.occurredAt ? 1 : -1;
  }
  if (a.id === b.id) return 0;
  return b.id > a.id ? 1 : -1;
}

// Date keys are `YYYY-MM-DD`, so this key cannot collide with a real day bucket.
const UNKNOWN_KEY = 'unknown';

/**
 * Group notifications by local calendar day (newest day first), sorting items
 * within each day by `occurredAt` descending then `id` descending. Rows whose
 * `occurredAt` and `createdAt` are both invalid land in one trailing
 * "Unknown date" group.
 */
export function groupByDay(items: NotificationView[], now: Date): NotificationDayGroup[] {
  const todayKey = toIsoDate(now);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterdayKey = toIsoDate(yesterday);

  const buckets = new Map<
    string,
    { dayStartMs: number; dayDate: Date | null; items: NotificationView[] }
  >();

  for (const item of items) {
    let localDate = new Date(item.occurredAt);
    if (Number.isNaN(localDate.getTime())) {
      localDate = new Date(item.createdAt);
    }
    if (Number.isNaN(localDate.getTime())) {
      let bucket = buckets.get(UNKNOWN_KEY);
      if (!bucket) {
        bucket = { dayStartMs: Number.NEGATIVE_INFINITY, dayDate: null, items: [] };
        buckets.set(UNKNOWN_KEY, bucket);
      }
      bucket.items.push(item);
      continue;
    }
    const dayDate = new Date(localDate.getFullYear(), localDate.getMonth(), localDate.getDate());
    const key = toIsoDate(dayDate);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { dayStartMs: dayDate.getTime(), dayDate, items: [] };
      buckets.set(key, bucket);
    }
    bucket.items.push(item);
  }

  return Array.from(buckets.entries())
    .sort(([, a], [, b]) => b.dayStartMs - a.dayStartMs)
    .map(([key, bucket]) => ({
      key,
      label:
        key === UNKNOWN_KEY
          ? 'Unknown date'
          : formatDayLabel(bucket.dayDate as Date, key, now, todayKey, yesterdayKey),
      items: [...bucket.items].sort(compareItemsDescending),
    }));
}
