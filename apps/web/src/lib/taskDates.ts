import type { TaskStatus } from '../types/achilles';

export const WORKSPACE_TODAY_ISO = '2026-12-01';

const MS_PER_DAY = 86_400_000;

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const MONTH_INDEX_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function makeUtcDate(year: number, monthIndex: number, day: number): Date | null {
  const date = new Date(Date.UTC(year, monthIndex, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== monthIndex ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

export function isIsoDate(value?: string): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return false;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  return makeUtcDate(year, month - 1, day) !== null;
}

export function toIsoDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseTaskDate(value?: string): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1], 10);
    const month = Number.parseInt(isoMatch[2], 10);
    const day = Number.parseInt(isoMatch[3], 10);
    return makeUtcDate(year, month - 1, day);
  }

  const lower = trimmed.toLowerCase();
  if (
    lower === 'triage' ||
    lower === 'backlog' ||
    lower === 'no due date' ||
    lower === 'unscheduled'
  ) {
    return null;
  }

  const workspaceYear = Number.parseInt(WORKSPACE_TODAY_ISO.slice(0, 4), 10);

  if (lower.includes('today')) {
    return parseTaskDate(WORKSPACE_TODAY_ISO);
  }
  if (lower.includes('tomorrow')) {
    return parseTaskDate(addDaysIso(WORKSPACE_TODAY_ISO, 1));
  }
  if (lower.includes('yesterday')) {
    return parseTaskDate(addDaysIso(WORKSPACE_TODAY_ISO, -1));
  }

  // Fallback for legacy strings like "Dec 4", "Thu, Dec 3", "Jan 5, 2027"
  const monthMatch = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s*(\d{4}))?/i.exec(
    trimmed
  );
  if (monthMatch) {
    const monthIndex = MONTH_INDEX_MAP[monthMatch[1].toLowerCase()];
    const day = Number.parseInt(monthMatch[2], 10);
    const year = monthMatch[3] ? Number.parseInt(monthMatch[3], 10) : workspaceYear;
    if (monthIndex !== undefined) {
      return makeUtcDate(year, monthIndex, day);
    }
  }

  return null;
}

export function addDaysIso(baseIso: string, deltaDays: number): string {
  const base = parseTaskDate(baseIso) ?? parseTaskDate(WORKSPACE_TODAY_ISO)!;
  const shifted = new Date(base.getTime() + deltaDays * MS_PER_DAY);
  return toIsoDate(shifted);
}

export function normalizeTaskDate(value?: string): string {
  const parsed = parseTaskDate(value);
  return parsed ? toIsoDate(parsed) : '';
}

export function diffDaysFromToday(
  dueDate?: string,
  referenceIso: string = WORKSPACE_TODAY_ISO
): number | null {
  const target = parseTaskDate(dueDate);
  const ref = parseTaskDate(referenceIso) ?? parseTaskDate(WORKSPACE_TODAY_ISO)!;
  if (!target) return null;
  return Math.round((target.getTime() - ref.getTime()) / MS_PER_DAY);
}

export function isTaskOverdue(
  dueDate?: string,
  completed?: boolean,
  status?: TaskStatus,
  todayIso?: string
): boolean {
  if (completed || status === 'done' || status === 'declined') return false;
  const diff = diffDaysFromToday(dueDate, todayIso);
  if (diff === null) return false;
  return diff < 0;
}

export function isTaskDueToday(
  dueDate?: string,
  completed?: boolean,
  status?: TaskStatus,
  todayIso?: string
): boolean {
  if (completed || status === 'done' || status === 'declined') return false;
  const diff = diffDaysFromToday(dueDate, todayIso);
  return diff === 0;
}

export function getTaskDateBucket(
  dueDate?: string,
  completed?: boolean,
  status?: TaskStatus
): 'overdue' | 'today' | 'upcoming' {
  const diff = diffDaysFromToday(dueDate);
  if (diff === null) return 'upcoming';
  if (completed || status === 'done' || status === 'declined') {
    return diff === 0 ? 'today' : 'upcoming';
  }
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  return 'upcoming';
}

function referenceYearOf(referenceIso: string = WORKSPACE_TODAY_ISO): number {
  const ref = parseTaskDate(referenceIso) ?? parseTaskDate(WORKSPACE_TODAY_ISO)!;
  return ref.getUTCFullYear();
}

function formatUtcShortDate(
  date: Date,
  includeYearIfDifferent = true,
  referenceIso: string = WORKSPACE_TODAY_ISO
): string {
  const referenceYear = referenceYearOf(referenceIso);
  const month = MONTHS_SHORT[date.getUTCMonth()];
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();
  if (includeYearIfDifferent && year !== referenceYear) {
    return `${month} ${day}, ${year}`;
  }
  return `${month} ${day}`;
}

export function formatTaskDueDate(
  dueDate?: string,
  options?: {
    completed?: boolean;
    status?: TaskStatus;
    includeOverduePrefix?: boolean;
    /** The demo day when left out; server data passes the real day. */
    todayIso?: string;
  }
): string {
  const parsed = parseTaskDate(dueDate);
  if (!parsed) return 'No due date';

  const diff = diffDaysFromToday(dueDate, options?.todayIso);
  if (diff === null) return 'No due date';

  const overdue = isTaskOverdue(dueDate, options?.completed, options?.status, options?.todayIso);
  if (overdue) {
    if (diff === -1) {
      return options?.includeOverduePrefix ? 'Overdue · Yesterday' : 'Yesterday';
    }
    return options?.includeOverduePrefix
      ? `Overdue · ${Math.abs(diff)}d`
      : formatUtcShortDate(parsed, true, options?.todayIso);
  }

  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';

  return formatUtcShortDate(parsed, true, options?.todayIso);
}

export function formatDateRange(
  startDate?: string,
  endDate?: string,
  todayIso: string = WORKSPACE_TODAY_ISO
): string {
  const s = parseTaskDate(startDate);
  const e = parseTaskDate(endDate);
  if (!s && !e) return 'Unscheduled';
  if (s && !e) return `Starts ${formatUtcShortDate(s, true, todayIso)}`;
  if (!s && e) return `Due ${formatUtcShortDate(e, true, todayIso)}`;
  if (!s || !e) return 'Unscheduled';

  const referenceYear = referenceYearOf(todayIso);
  const sYear = s.getUTCFullYear();
  const eYear = e.getUTCFullYear();

  if (sYear !== eYear) {
    return `${formatUtcShortDate(s, false, todayIso)}, ${sYear} – ${formatUtcShortDate(e, false, todayIso)}, ${eYear}`;
  }
  if (sYear !== referenceYear) {
    return `${formatUtcShortDate(s, false, todayIso)} – ${formatUtcShortDate(e, false, todayIso)}, ${eYear}`;
  }
  return `${formatUtcShortDate(s, false, todayIso)} – ${formatUtcShortDate(e, false, todayIso)}`;
}

export function compareByDueDate(
  a: { dueDate?: string; completed?: boolean },
  b: { dueDate?: string; completed?: boolean }
): number {
  const da = parseTaskDate(a.dueDate);
  const db = parseTaskDate(b.dueDate);
  if (!da && !db) return 0;
  if (!da) return 1;
  if (!db) return -1;
  return da.getTime() - db.getTime();
}

export interface TimelineDay {
  iso: string;
  dayNum: number;
  monthShort: string;
  year: number;
  isFirstOfMonth: boolean;
  isWeekend: boolean;
  isToday: boolean;
}

export interface TimelineBarMetrics {
  leftPercent: number;
  widthPercent: number;
  isMilestone: boolean;
}

export interface TimelineWindow {
  startIso: string;
  endIso: string;
  totalDays: number;
  days: TimelineDay[];
  todayPercent: number | null;
  getBarMetrics: (startDate?: string, endDate?: string) => TimelineBarMetrics | null;
}

export function computeTimelineWindow(
  ranges: Array<{ startDate?: string; endDate?: string }>
): TimelineWindow {
  const todayDate = parseTaskDate(WORKSPACE_TODAY_ISO)!;
  let minMs = todayDate.getTime();
  let maxMs = todayDate.getTime();
  let hasRangeDates = false;

  for (const r of ranges) {
    const s = parseTaskDate(r.startDate);
    const e = parseTaskDate(r.endDate);
    if (s) {
      hasRangeDates = true;
      if (s.getTime() < minMs) minMs = s.getTime();
      if (s.getTime() > maxMs) maxMs = s.getTime();
    }
    if (e) {
      hasRangeDates = true;
      if (e.getTime() < minMs) minMs = e.getTime();
      if (e.getTime() > maxMs) maxMs = e.getTime();
    }
  }

  let startIso = toIsoDate(new Date(minMs));
  let endIso = hasRangeDates
    ? addDaysIso(toIsoDate(new Date(maxMs)), 1)
    : addDaysIso(WORKSPACE_TODAY_ISO, 27);

  const rawDays =
    Math.round(
      (parseTaskDate(endIso)!.getTime() - parseTaskDate(startIso)!.getTime()) / MS_PER_DAY
    ) + 1;

  const totalDays = Math.max(21, rawDays);
  if (rawDays < totalDays) {
    endIso = addDaysIso(startIso, totalDays - 1);
  }

  const startMs = parseTaskDate(startIso)!.getTime();
  const days: TimelineDay[] = [];

  for (let i = 0; i < totalDays; i++) {
    const iso = addDaysIso(startIso, i);
    const d = parseTaskDate(iso)!;
    const dayNum = d.getUTCDate();
    const dow = d.getUTCDay();
    days.push({
      iso,
      dayNum,
      monthShort: MONTHS_SHORT[d.getUTCMonth()],
      year: d.getUTCFullYear(),
      isFirstOfMonth: dayNum === 1,
      isWeekend: dow === 0 || dow === 6,
      isToday: iso === WORKSPACE_TODAY_ISO,
    });
  }

  const todayOffset = Math.round((todayDate.getTime() - startMs) / MS_PER_DAY);
  const todayPercent =
    todayOffset >= 0 && todayOffset < totalDays
      ? ((todayOffset + 0.5) / totalDays) * 100
      : null;

  const getBarMetrics = (startDate?: string, endDate?: string): TimelineBarMetrics | null => {
    const s = parseTaskDate(startDate);
    const e = parseTaskDate(endDate);
    if (!s && !e) return null;

    if (!s && e) {
      const offset = Math.round((e.getTime() - startMs) / MS_PER_DAY);
      const clampedOffset = Math.max(0, Math.min(totalDays - 1, offset));
      return {
        leftPercent: ((clampedOffset + 0.5) / totalDays) * 100,
        widthPercent: (1 / totalDays) * 100,
        isMilestone: true,
      };
    }

    const effectiveStart = s!;
    const effectiveEnd = e && e.getTime() >= effectiveStart.getTime() ? e : effectiveStart;
    const startOffset = Math.round((effectiveStart.getTime() - startMs) / MS_PER_DAY);
    const endOffset = Math.round((effectiveEnd.getTime() - startMs) / MS_PER_DAY);
    const clampedStart = Math.max(0, Math.min(totalDays - 1, startOffset));
    const clampedEnd = Math.max(clampedStart, Math.min(totalDays - 1, endOffset));
    const spanDays = clampedEnd - clampedStart + 1;

    const leftPercent = (clampedStart / totalDays) * 100;
    const widthPercent = Math.min(100 - leftPercent, Math.max((1 / totalDays) * 100, (spanDays / totalDays) * 100));

    return {
      leftPercent,
      widthPercent,
      isMilestone: false,
    };
  };

  return {
    startIso,
    endIso,
    totalDays,
    days,
    todayPercent,
    getBarMetrics,
  };
}
