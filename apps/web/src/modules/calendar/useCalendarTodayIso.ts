import { useEffect, useState } from 'react';
import { calendarNowInZone } from './calendarNow';

/** One state change per minute, so clock-driven values re-render without user action. */
export function useMinuteTick(): number {
  const [minuteTick, setMinuteTick] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const id = window.setInterval(() => setMinuteTick(Math.floor(Date.now() / 60_000)), 60_000);
    return () => window.clearInterval(id);
  }, []);
  return minuteTick;
}

/** Today in the calendar's zone, re-read every minute so the day rolls over at the zone midnight. */
export function useCalendarTodayIso(timeZone: string): string {
  const minuteTick = useMinuteTick();
  void minuteTick;
  return calendarNowInZone(Date.now(), timeZone).dateIso;
}
