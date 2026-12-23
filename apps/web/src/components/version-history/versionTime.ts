import { addDays, formatDayHeader, toIsoDate } from '../../lib/schedule';

/** When a version was made, in the viewer's zone: "Today, 14:05", "Yesterday, 09:12", "3 Dec, 09:12". */
export function formatVersionTime(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const day = toIsoDate(date);
  const today = toIsoDate(now);
  if (day === today) return `Today, ${time}`;
  if (day === addDays(today, -1)) return `Yesterday, ${time}`;
  const { dayNumber, monthShort } = formatDayHeader(day);
  const year = date.getFullYear() === now.getFullYear() ? '' : ` ${date.getFullYear()}`;
  return `${dayNumber} ${monthShort}${year}, ${time}`;
}

/** A day to come, in the viewer's zone: "12 January", with the year when it is not this one. */
export function formatVersionDay(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year });
}
