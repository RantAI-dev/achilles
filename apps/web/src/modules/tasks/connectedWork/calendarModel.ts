import type { TaskItem, TaskProject } from '../../../types/achilles';
import type { ContextKey } from '../workTeams/contract';
import {
  contextId,
  contextKind,
  isArchivedProjectItem,
  isDone,
  isEpic,
} from './itemRules';
import type {
  CalendarMarkerKind,
  CalendarSourceKind,
  ItemResourceLink,
  WorkCalendarEntry,
  WorkCalendarMarker,
} from './types';

export interface SharedCalendarInput {
  items: readonly TaskItem[];
  projects: readonly TaskProject[];
  context: ContextKey;
  inContext: (task: TaskItem, key: ContextKey) => boolean;
  /** Visible linked meetings with a calendar date, already permission-checked by the caller. */
  meetings?: readonly { id: string; title: string; dateOn: string; subtitle?: string }[];
}

export function markerKey(itemId: string, markerKind: CalendarMarkerKind): string {
  return `${markerKind}:${itemId}`;
}

/**
 * Shared schedule for one product/project context (C07 work-schedules):
 * active deadlines, publication dates and linked meetings for visible in-context items only.
 * Personal blocks are never passed in, so they cannot leak into the shared schedule.
 */
export function sharedCalendarEntries(input: SharedCalendarInput): WorkCalendarEntry[] {
  const seen = new Set<string>();
  const rows: WorkCalendarEntry[] = [];
  const add = (row: WorkCalendarEntry) => {
    if (seen.has(row.key)) return;
    seen.add(row.key);
    rows.push(row);
  };
  for (const item of input.items) {
    if (seen.has(`item:${item.id}`) || isEpic(item)) continue;
    if (!input.inContext(item, input.context)) continue;
    if (isArchivedProjectItem(item, input.projects)) continue;
    seen.add(`item:${item.id}`);
    const label = item.key ?? 'Work item';
    if (item.dueDate && !isDone(item)) {
      add({
        key: markerKey(item.id, 'deadline'),
        type: 'Deadline',
        dateOn: item.dueDate,
        title: item.title,
        subtitle: `${label} · Deadline`,
        itemId: item.id,
      });
    }
    if (item.publishDate) {
      add({
        key: markerKey(item.id, 'publication'),
        type: 'Publication',
        dateOn: item.publishDate,
        title: item.title,
        subtitle: `${label} · Publication`,
        itemId: item.id,
      });
    }
  }
  for (const meeting of input.meetings ?? []) {
    add({
      key: `meeting:${meeting.id}:${meeting.dateOn}`,
      type: 'Meeting',
      dateOn: meeting.dateOn,
      title: meeting.title,
      subtitle: meeting.subtitle ?? 'Linked meeting',
      meetingId: meeting.id,
    });
  }
  return rows.sort((a, b) => a.dateOn.localeCompare(b.dateOn) || a.key.localeCompare(b.key));
}

export interface MarkerSource {
  kind: CalendarSourceKind;
  id: string;
  tasks: readonly TaskItem[];
}

/**
 * Personal Calendar markers from opted-in Work layers. Dedupe is by itemId and markerKind across
 * all layers; a deadline and a publication on the same day stay two separate markers.
 */
export function collectWorkMarkers(
  sources: readonly MarkerSource[],
  projects: readonly TaskProject[]
): WorkCalendarMarker[] {
  const byKey = new Map<string, WorkCalendarMarker>();
  for (const source of sources) {
    const isSingleItem = source.kind === 'item';
    const sourceKey = `${source.kind}:${source.id}`;
    for (const item of source.tasks) {
      if (isEpic(item) || isArchivedProjectItem(item, projects)) continue;
      const subtitle = item.key ?? 'Work item';
      if (item.dueDate && (isSingleItem || !isDone(item))) {
        const key = markerKey(item.id, 'deadline');
        if (!byKey.has(key)) {
          byKey.set(key, {
            key,
            markerKind: 'deadline',
            dateOn: item.dueDate,
            title: item.title,
            subtitle: `${subtitle} · Deadline`,
            itemId: item.id,
            sourceId: sourceKey,
          });
        }
      }
      if (item.publishDate) {
        const key = markerKey(item.id, 'publication');
        if (!byKey.has(key)) {
          byKey.set(key, {
            key,
            markerKind: 'publication',
            dateOn: item.publishDate,
            title: item.title,
            subtitle: `${subtitle} · Publication`,
            itemId: item.id,
            sourceId: sourceKey,
          });
        }
      }
    }
  }
  return [...byKey.values()].sort(
    (a, b) => a.dateOn.localeCompare(b.dateOn) || a.key.localeCompare(b.key)
  );
}

/** The calendar layer a product/project context follows when the user opts in. */
export function subscriptionForContext(context: ContextKey): {
  kind: 'product' | 'project';
  id: string;
} {
  return { kind: contextKind(context), id: contextId(context) };
}

/** Meeting ids explicitly linked to one of the given items (origin source or stored reference). */
export function linkedMeetingIds(
  items: readonly TaskItem[],
  links: readonly ItemResourceLink[]
): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.sourceModule === 'meetings' && item.sourceEntityId) ids.add(item.sourceEntityId);
  }
  const itemIds = new Set(items.map((item) => item.id));
  for (const link of links) {
    if (!itemIds.has(link.itemId)) continue;
    if (link.source.sourceModule === 'meetings') ids.add(link.source.resourceId);
  }
  return ids;
}

export interface CalendarEventLike {
  id: string;
  title: string;
  startAt: string;
  startOn?: string | null;
  isAllDay?: boolean;
  calendarEventId?: string | null;
  conference?: unknown;
}

function meetingIdOfEvent(event: CalendarEventLike): string | null {
  if (typeof event.conference === 'object' && event.conference !== null) {
    const c = event.conference as Record<string, unknown>;
    if (c.provider === 'achilles' && typeof c.meetingId === 'string') return c.meetingId;
  }
  return null;
}

/**
 * Dates of linked meetings that actually have a visible Calendar event. Events without a meeting
 * link are ignored, so a viewer's private block never becomes a shared Work calendar entry.
 */
export function linkedMeetingDates(input: {
  linkedMeetingIds: ReadonlySet<string>;
  meetings: readonly CalendarEventLike[];
  events: readonly CalendarEventLike[];
  dateOfInstant: (startAt: string) => string;
}): { id: string; title: string; dateOn: string }[] {
  const rows: { id: string; title: string; dateOn: string }[] = [];
  const seen = new Set<string>();
  const events = input.events.filter((event) => event.id && event.title);
  for (const event of events) {
    // A personal block scheduled from Work has no Achilles conference and no meeting id.
    const meetingId = meetingIdOfEvent(event) ?? null;
    const byCalendarLink = input.meetings.find(
      (meeting) => meeting.calendarEventId && meeting.calendarEventId === event.id
    )?.id;
    const linkedId = meetingId ?? byCalendarLink ?? null;
    if (!linkedId || !input.linkedMeetingIds.has(linkedId)) continue;
    const dateOn = event.isAllDay && event.startOn
      ? event.startOn
      : input.dateOfInstant(event.startAt);
    const key = `${linkedId}:${dateOn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ id: linkedId, title: event.title, dateOn });
  }
  return rows.sort((a, b) => a.dateOn.localeCompare(b.dateOn) || a.id.localeCompare(b.id));
}
