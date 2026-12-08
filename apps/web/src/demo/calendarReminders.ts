// Calendar reminders (docs/calendar-meetings.md "Calendar"). A reminder fires `reminderMinutes` before an
// occurrence starts, once, to the organizer and each attendee still going. The demo keeps no job table: a pass
// over the records finds what is due. Like the server's max(start - reminder, now) job, a reminder whose time
// is already past when the record was written still fires at once for the next occurrence that had not started
// yet; an occurrence that had already started when the record was written gets none.
import { rowAnswers } from './calendarAnswers';
import { notifyReminder } from './calendarNotifications';
import { hasRule, isExceptionRecord, occurrenceRows, replacedKeys } from './calendarSeriesRows';
import { projectAllDayRange } from './calendarTime';
import type { CalendarEventRecord } from './calendarStore';
import type { DemoStore } from './store';

const MS_PER_MINUTE = 60_000;
/** How often a browser session checks the wall clock; a reminder is delivered within one interval of its time. */
export const REMINDER_CHECK_MS = 15_000;

/** The org's reminder clock: the wall clock plus whatever `advanceScheduledJobs` has moved it forward. */
export function reminderNowMs(store: DemoStore, orgId: string): number {
  return Date.now() + (store.calendar.reminderOffsetMs.get(orgId) ?? 0);
}

/** Moves the org's reminder clock forward and delivers what is due by then. Repeated calls deliver each reminder once. */
export function advanceReminderClock(
  store: DemoStore,
  orgId: string,
  advanceSeconds: number,
): { processed: number; succeeded: number; failed: number; retried: number } {
  const seconds = Number.isFinite(advanceSeconds) ? Math.max(0, advanceSeconds) : 0;
  const offset = store.calendar.reminderOffsetMs.get(orgId) ?? 0;
  store.calendar.reminderOffsetMs.set(orgId, offset + Math.round(seconds * 1000));
  const fired = fireDueReminders(store, orgId, reminderNowMs(store, orgId));
  return { processed: fired, succeeded: fired, failed: 0, retried: 0 };
}

interface DueRow {
  /** The record the reminder is about: the master for an occurrence, else the exception or single event. */
  rec: CalendarEventRecord;
  occurrence: boolean;
  key: string | null;
  startAtMs: number;
}

function dueRows(store: DemoStore, all: CalendarEventRecord[], rec: CalendarEventRecord, armedMs: number, nowMs: number): DueRow[] {
  const remMs = rec.reminderMinutes! * MS_PER_MINUTE;
  if (hasRule(rec)) {
    const tz = store.calendar.getSettings(rec.orgId).defaultTimeZone;
    const rows = occurrenceRows(rec, replacedKeys(all, rec.id), tz, { fromMs: armedMs, toMs: nowMs + remMs });
    return rows.map((r) => ({ rec, occurrence: true, key: r.key, startAtMs: r.startAtMs }));
  }
  if (rec.isAllDay) {
    // The server projects an all-day occurrence to midnight at its start date in the org default zone.
    if (!rec.startOn || !rec.endOn) return [];
    const tz = store.calendar.getSettings(rec.orgId).defaultTimeZone;
    const projected = projectAllDayRange(rec.startOn, rec.endOn, tz);
    if (!projected) return [];
    return [{ rec, occurrence: false, key: rec.recurrenceInstanceStart, startAtMs: projected.startAtMs }];
  }
  if (rec.startAtMs === null) return [];
  return [{ rec, occurrence: false, key: rec.recurrenceInstanceStart, startAtMs: rec.startAtMs }];
}

/** Delivers every reminder of `orgId` due at `nowMs` that has not been delivered yet. Returns how many it delivered. */
export function fireDueReminders(store: DemoStore, orgId: string, nowMs: number): number {
  const all = [...store.calendar.events.values()];
  const delivered = store.calendar.deliveredReminders;
  let fired = 0;

  for (const rec of all) {
    if (rec.orgId !== orgId || rec.cancelledAt !== null || rec.reminderMinutes === null || rec.kind === 'ooo') continue;
    if (isExceptionRecord(rec)) {
      const master = all.find((m) => m.id === rec.seriesId);
      if (!master || master.cancelledAt !== null) continue;
    }
    const armedMs = Date.parse(rec.updatedAt);
    if (nowMs < armedMs) continue;
    const remMs = rec.reminderMinutes * MS_PER_MINUTE;

    for (const row of dueRows(store, all, rec, armedMs, nowMs)) {
      const reminderAtMs = row.startAtMs - remMs;
      // The server clamps the job to now for the next occurrence that has not started, so a reminder
      // time already past when the record was written still fires at once; one that had started does not.
      if (row.startAtMs <= armedMs || reminderAtMs > nowMs) continue;
      const dedupeKey = `${row.rec.id}|${row.key ?? 'single'}`;
      if (delivered.has(dedupeKey)) continue;
      delivered.add(dedupeKey);
      fired += 1;

      const answers = rowAnswers(store, { event: row.rec, occurrence: row.occurrence, key: row.key });
      const recipients = new Set<string>([row.rec.organizerId]);
      for (const [userId, answer] of answers) {
        if (answer.rsvp !== 'declined') recipients.add(userId);
      }
      notifyReminder(store, row.rec, [...recipients], dedupeKey);
    }
  }
  return fired;
}

const reminderTimers = new WeakMap<DemoStore, ReturnType<typeof setInterval>>();

/**
 * Browser sessions check the wall clock on a timer, so reminders fire without a request. The contract store
 * has no timer: its tests move the clock with `advanceScheduledJobs`. `checkMs` overrides `REMINDER_CHECK_MS`
 * (tests pass a short interval).
 */
export function startReminderClock(store: DemoStore, checkMs: number = REMINDER_CHECK_MS): void {
  if (reminderTimers.has(store)) return;
  const ms = Number.isFinite(checkMs) && checkMs > 0 ? checkMs : REMINDER_CHECK_MS;
  const timer = setInterval(() => {
    const orgIds = new Set([...store.calendar.events.values()].map((e) => e.orgId));
    for (const orgId of orgIds) fireDueReminders(store, orgId, reminderNowMs(store, orgId));
  }, ms);
  (timer as { unref?: () => void }).unref?.();
  reminderTimers.set(store, timer);
}

/** Stops the timer started by `startReminderClock`; tests call this for cleanup. */
export function stopReminderClock(store: DemoStore): void {
  const timer = reminderTimers.get(store);
  if (!timer) return;
  clearInterval(timer);
  reminderTimers.delete(store);
}
