export interface WorkDay {
  index: number;
  label: string;
  shortLabel: string;
  date: string;
  dayNumber: number;
  isToday?: boolean;
}

export const WORK_WEEK_RANGE_LABEL = 'Nov 30 – Dec 4';
export const WORK_WEEK_FULL_RANGE_LABEL = 'Nov 30 – Dec 4, 2026';
export const WORK_WEEK_MONTH_LABEL = 'December 2026';

export const TODAY_DAY_INDEX = 0;

export const WORK_DAYS: WorkDay[] = [
  { index: 0, label: 'Mon', shortLabel: 'Mon Nov 30', date: 'Nov 30', dayNumber: 30, isToday: true },
  { index: 1, label: 'Tue', shortLabel: 'Tue Dec 1', date: 'Dec 1', dayNumber: 1, isToday: false },
  { index: 2, label: 'Wed', shortLabel: 'Wed Dec 2', date: 'Dec 2', dayNumber: 2, isToday: false },
  { index: 3, label: 'Thu', shortLabel: 'Thu Dec 3', date: 'Dec 3', dayNumber: 3, isToday: false },
  { index: 4, label: 'Fri', shortLabel: 'Fri Dec 4', date: 'Dec 4', dayNumber: 4, isToday: false },
];

export const WORK_HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17] as const;
export const WORK_DAY_START_HOUR = 9;
export const WORK_DAY_END_HOUR = 18;

export function formatHour(hour: number): string {
  const totalMinutes = Math.round(hour * 60);
  const whole = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${String(whole).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

export const START_TIME_OPTIONS: { value: string; label: string }[] = [
  9, 9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 14.5, 15, 15.5, 16, 16.5, 17, 17.5,
].map((h) => ({
  value: String(h),
  label: formatHour(h),
}));

export const DURATION_OPTIONS: { value: string; label: string }[] = [
  { value: '0.5', label: '30 min' },
  { value: '1', label: '1 hour' },
  { value: '1.5', label: '1.5 hours' },
  { value: '2', label: '2 hours' },
];

export function clampEventSlot(
  startHour: number,
  durationHours: number
): { startHour: number; durationHours: number } {
  const safeStart = Number.isFinite(startHour) ? startHour : WORK_DAY_START_HOUR;
  const safeDuration = Number.isFinite(durationHours) ? durationHours : 1;

  const clampedStart = Math.min(
    Math.max(WORK_DAY_START_HOUR, safeStart),
    WORK_DAY_END_HOUR - 0.5
  );
  const maxDuration = WORK_DAY_END_HOUR - clampedStart;
  const clampedDuration = Math.min(Math.max(0.5, safeDuration), maxDuration);

  return {
    startHour: clampedStart,
    durationHours: clampedDuration,
  };
}

export function getDynamicGreeting(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}
