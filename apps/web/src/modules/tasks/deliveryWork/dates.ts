import { WORKSPACE_TODAY_ISO, addDaysIso, isIsoDate } from '../../../lib/taskDates';

export const TODAY_ISO = WORKSPACE_TODAY_ISO;
export const WORKLOAD_HORIZON_DAYS = 6;

export function isValidDate(value: string | undefined | null): value is string {
  return typeof value === 'string' && isIsoDate(value);
}

export function dateError(value: string, label = 'Date'): string | null {
  if (!value.trim()) return `${label} is required.`;
  if (!isValidDate(value.trim())) return `${label} must be a valid date in YYYY-MM-DD form.`;
  return null;
}

export function validateDateRange(startDate: string, dueDate: string): string | null {
  if (startDate && dueDate && isValidDate(startDate) && isValidDate(dueDate) && startDate > dueDate) {
    return 'Start date cannot be after due date.';
  }
  return null;
}

export function addCalendarDays(iso: string, days: number): string {
  return addDaysIso(iso, days);
}

export function maxIso(...values: Array<string | undefined | null>): string | null {
  const valid = values.filter((v): v is string => Boolean(v && isValidDate(v)));
  if (!valid.length) return null;
  return valid.sort().at(-1) ?? null;
}

export function minIso(...values: Array<string | undefined | null>): string | null {
  const valid = values.filter((v): v is string => Boolean(v && isValidDate(v)));
  if (!valid.length) return null;
  return valid.sort()[0] ?? null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDate(iso?: string | null): string {
  if (!iso || !isValidDate(iso)) return 'No date';
  const [, month, day] = iso.split('-');
  const monthIndex = Number(month) - 1;
  return `${MONTHS[monthIndex] ?? month} ${Number(day)}`;
}

export function formatDateLong(iso?: string | null): string {
  if (!iso || !isValidDate(iso)) return 'No date';
  const [year, month, day] = iso.split('-');
  return `${MONTHS[Number(month) - 1] ?? month} ${Number(day)}, ${year}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function todayOr(value?: string): string {
  return value && isValidDate(value) ? value : TODAY_ISO;
}
