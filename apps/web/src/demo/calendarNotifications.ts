// Calendar notifications the demo ingests (docs/calendar-meetings.md "Calendar"): an answer or a proposed
// time notifies the organizer, and a reminder notifies the organizer and each attendee still going.
// Rows go through the same ingest as chat, so unread counts, DND and the list read the same in both doors.
import type { CalendarEventRecord } from './calendarStore';
import type { DemoStore } from './store';

let rsvpSeq = 0;

/** The notification target of a record: a series master, a single event, or an exception under its master. */
export function calendarTarget(rec: CalendarEventRecord): { type: string; id: string; parentId: string | null } {
  return { type: 'calendar_event', id: rec.id, parentId: rec.seriesId };
}

const RSVP_LABELS: Record<string, string> = {
  accepted: 'Accepted',
  tentative: 'Tentative',
  declined: 'Declined',
};

/** One unread row per attendee and event: a changed answer updates it in place. */
export function notifyRsvp(store: DemoStore, rec: CalendarEventRecord, actorId: string, rsvp: string): void {
  const label = RSVP_LABELS[rsvp] ?? rsvp;
  rsvpSeq += 1;
  store.notifications.ingestDraft(store, {
    recipientOrgId: rec.orgId,
    recipientUserId: rec.organizerId,
    kind: 'calendar_rsvp',
    source: 'calendar',
    actorId,
    target: calendarTarget(rec),
    preview: `${label}: ${rec.title}`,
    groupKey: `${rec.id}|${actorId}`,
    groupSeq: rsvpSeq,
  });
}

export function notifyProposed(store: DemoStore, rec: CalendarEventRecord, actorId: string): void {
  store.notifications.ingestDraft(store, {
    recipientOrgId: rec.orgId,
    recipientUserId: rec.organizerId,
    kind: 'calendar_time_proposed',
    source: 'calendar',
    actorId,
    target: calendarTarget(rec),
    preview: `New time proposed: ${rec.title}`,
    groupKey: null,
    groupSeq: null,
  });
}

/** One reminder per recipient and occurrence: `dedupeKey` names the record and its occurrence. */
export function notifyReminder(
  store: DemoStore,
  rec: CalendarEventRecord,
  recipientIds: readonly string[],
  dedupeKey: string,
): void {
  for (const recipientId of recipientIds) {
    store.notifications.ingestDraft(store, {
      recipientOrgId: rec.orgId,
      recipientUserId: recipientId,
      kind: 'calendar_reminder',
      source: 'calendar',
      actorId: null,
      target: calendarTarget(rec),
      preview: rec.title,
      groupKey: dedupeKey,
      groupSeq: null,
      once: true,
    });
  }
}
