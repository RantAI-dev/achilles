import { useMemo } from 'react';
import { useDirectoryEntry } from '../../api/queries/useContacts';
import { getTimezoneIana } from '../../lib/schedule';
import { offsetFromViewer, toMinutes, type WorkingHours } from '../../lib/workingHours';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { useActingCaller } from '../../store/useActingCaller';
import { useWorkHoursPrefs } from './workHoursPrefs';

export interface HourRange {
  start: number;
  end: number;
}

/** Where a person's grid hours come from, first match wins. */
export type HoursSource = 'browser' | 'profile' | 'company';

/**
 * A directory profile's working hours as hours of the calendar's zone. Null without hours, with a
 * zone the runtime does not know, or when the range would cross midnight in the calendar's zone.
 */
export function profileHoursIn(
  hours: WorkingHours | null | undefined,
  profileZone: string | null | undefined,
  calendarZone: string,
  now: Date
): HourRange | null {
  if (!hours) return null;
  const offset = profileZone ? offsetFromViewer(profileZone, calendarZone, now) : 0;
  if (offset === null) return null;
  const start = (toMinutes(hours.start) - offset) / 60;
  const end = (toMinutes(hours.end) - offset) / 60;
  if (start < 0 || end > 24 || end <= start) return null;
  return { start, end };
}

/** The working hours on `userId`'s directory profile, in the calendar's zone. */
export function useProfileHours(userId: string | null | undefined): HourRange | null {
  const entry = useDirectoryEntry(userId);
  const calendarZone = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  return useMemo(
    () => profileHoursIn(entry?.workingHours, entry?.timeZone, calendarZone, new Date()),
    [entry?.workingHours, entry?.timeZone, calendarZone]
  );
}

/**
 * The caller's own grid hours: a choice made on this browser, else the hours on their profile
 * (what colleagues see), else the company hours. The server gives a guest no profile hours, so a
 * guest's directory is never asked for.
 */
export function useOwnHours(company: { workStartHour: number; workEndHour: number }) {
  const { id: callerId, isGuest } = useActingCaller();
  const { prefs, setHours, toggleFold } = useWorkHoursPrefs(callerId);
  const profile = useProfileHours(isGuest ? null : callerId);
  const fallback: HourRange = profile ?? { start: company.workStartHour, end: company.workEndHour };
  const hours: HourRange = prefs.hours ?? fallback;
  const source: HoursSource = prefs.hours ? 'browser' : profile ? 'profile' : 'company';
  return { hours, source, fallback, fallbackSource: (profile ? 'profile' : 'company') as HoursSource, prefs, setHours, toggleFold };
}
