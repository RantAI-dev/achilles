// The calendar side of a team delete on the demo door, mirroring the server's team removal
// (crates/achilles-calendar/src/events/team_removal.rs): every family holding a row of the team
// is snapshotted, the team's rows are removed (a deleted master takes all its exceptions,
// whatever layer they have; a surviving master loses only its live team rows, while a cancelled
// team exception stays as a personal row without a team so the cancelled occurrence does not
// come back), and the difference becomes meeting terminations and roster syncs through the
// family diff. The team rows themselves go between the removal and the second snapshot, as
// the server's transaction commits the row deletes and the team delete together.
import { reminderNowMs } from '../calendarReminders';
import type { CalendarEventRecord } from '../calendarStore';
import { projectAllDayRange } from '../calendarTime';
import type { DemoStore } from '../store';
import { applyFamilyDiff, snapshotFamily } from './calendarSeriesMeetings';

/** When an occurrence starts: an all-day key is a date at UTC midnight, but the day starts in the org's zone. */
function occurrenceStartMs(master: CalendarEventRecord, key: string, timeZone: string): number {
  const day = key.slice(0, 10);
  const projected = master.isAllDay ? projectAllDayRange(day, day, timeZone) : null;
  return projected?.startAtMs ?? Date.parse(key);
}

/**
 * Removes `orgId`'s calendar rows of `teamId`, calls `deleteTeam` once the rows are gone, then
 * applies each affected family's meeting diff. Only rows of `orgId` are touched.
 */
export function removeTeamCalendarEvents(
  store: DemoStore,
  orgId: string,
  teamId: string,
  deleteTeam: () => void,
): void {
  const events = store.calendar.events;
  const familyIds = [
    ...new Set(
      [...events.values()]
        .filter((e) => e.orgId === orgId && e.teamId === teamId)
        .map((e) => e.seriesId ?? e.id),
    ),
  ].sort();
  const before = familyIds.map((masterId) => snapshotFamily(store, masterId));

  const removedIds = new Set<string>();
  const staleReminderKeys: string[] = [];
  const nowMs = reminderNowMs(store, orgId);
  const timeZone = store.calendar.getSettings(orgId).defaultTimeZone;

  for (const masterId of familyIds) {
    const master = events.get(masterId);
    const masterDeleted =
      master !== undefined && master.orgId === orgId && master.teamId === teamId;
    const rows: CalendarEventRecord[] = [];
    if (masterDeleted) {
      rows.push(master);
      for (const e of events.values()) {
        if (e.seriesId === masterId && e.orgId === orgId) rows.push(e);
      }
    } else {
      for (const e of events.values()) {
        if (e.seriesId === masterId && e.orgId === orgId && e.teamId === teamId) rows.push(e);
      }
    }

    // A cancelled team exception under a surviving master stays, moved to the personal layer
    // without a team: its occurrence answers, removals and delivered reminders stay, and no
    // occurrence comes back. Only live rows go.
    const goneRows = masterDeleted ? rows : rows.filter((row) => row.cancelledAt === null);
    if (!masterDeleted) {
      for (const row of rows) {
        if (row.cancelledAt !== null) {
          row.layer = 'personal';
          row.teamId = null;
        }
      }
    }

    for (const row of goneRows) {
      removedIds.add(row.id);
      events.delete(row.id);
    }

    if (masterDeleted) {
      store.calendar.occurrenceAnswers.delete(masterId);
    } else {
      const byKey = store.calendar.occurrenceAnswers.get(masterId);
      if (byKey) {
        for (const row of goneRows) {
          if (row.recurrenceInstanceStart !== null) byKey.delete(row.recurrenceInstanceStart);
        }
        if (byKey.size === 0) store.calendar.occurrenceAnswers.delete(masterId);
      }
      // A removed exception's occurrence shows again from the surviving master's rule. When it
      // has already started by the reminder clock the server never reminds for it, so its
      // reminder is recorded as delivered instead of firing for a past occurrence.
      if (master !== undefined) {
        for (const row of goneRows) {
          const key = row.recurrenceInstanceStart;
          if (key !== null && occurrenceStartMs(master, key, timeZone) <= nowMs) staleReminderKeys.push(`${masterId}|${key}`);
        }
      }
    }
  }

  // Room holds are derived from the event rows, so the rows' bookings go with them; the stored
  // per-person removals and delivered-reminder keys naming a removed row go too.
  for (const key of [...store.calendar.eventRemovals]) {
    const parts = key.split('|');
    if (parts[0] === orgId && parts[1] !== undefined && removedIds.has(parts[1])) {
      store.calendar.eventRemovals.delete(key);
    }
  }
  for (const key of [...store.calendar.deliveredReminders]) {
    if (removedIds.has(key.split('|')[0] ?? '')) store.calendar.deliveredReminders.delete(key);
  }
  for (const key of staleReminderKeys) store.calendar.deliveredReminders.add(key);

  deleteTeam();

  for (const snapshot of before) {
    applyFamilyDiff(store, snapshot, snapshotFamily(store, snapshot.masterId));
  }
}
