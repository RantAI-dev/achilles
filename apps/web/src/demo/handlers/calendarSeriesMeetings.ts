// The meetings of one series family around a calendar write (docs/calendar-meetings.md), as one
// before/after comparison: snapshot the family before the write, apply the difference after it.
// A series meeting's roster is the master's attendees plus every standing exception whose stored
// link names that meeting; an occurrence's own meeting (its link carries `occurrenceEventId`
// naming the row that stores it) belongs to that row alone. Terminations run first (`cancel`
// ends a meeting at once; `event_cancelled` stamps a live one and ends an idle one), then roster
// syncs. A link on a cancelled row only ever leads to `event_cancelled`, never to a cancel or a
// sync, so a split rewriting a tombstone's link cannot end a call that is running.
import { publishMeetingRosterChangedToAll } from '../meetingStatusEvents';
import { newCalendarId, type CalendarEventRecord } from '../calendarStore';
import type { DemoStore } from '../store';
import { endEventMeeting, eventCancelledMeeting } from './calendarConference';
import { isAchillesConference } from './calendarEventsValidate';

interface AchillesLink {
  meetingId: string;
  /** The row an occurrence's own meeting belongs to; absent on series and single links. */
  occurrenceEventId: string | null;
}

/** An Achilles link as an `{ meetingId, occurrenceEventId }` pair, or null for any other conference. */
export function achillesLinkOf(conf: Record<string, unknown> | null | undefined): AchillesLink | null {
  if (!isAchillesConference(conf)) return null;
  const c = conf as Record<string, unknown>;
  return {
    meetingId: c.meetingId as string,
    occurrenceEventId: typeof c.occurrenceEventId === 'string' ? c.occurrenceEventId : null,
  };
}

/** Whether a stored link is the owning row's own meeting link (see the file header). */
export function isOwnAchillesLink(conf: Record<string, unknown> | null | undefined, rowId: string): boolean {
  return achillesLinkOf(conf)?.occurrenceEventId === rowId;
}

interface RowSnapshot {
  cancelled: boolean;
}

interface MeetingSnapshot {
  meetingId: string;
  ownerRowId: string;
  ownerIsMaster: boolean;
  isOwn: boolean;
  ownerCancelled: boolean;
  orgId: string;
  organizerId: string;
  title: string;
  roster: Set<string>;
  /** Attendees of each standing row carrying this meeting, by row id (invitation additions). */
  rowAttendees: Map<string, Set<string>>;
}

export interface FamilySnapshot {
  masterId: string;
  masterPresent: boolean;
  masterCancelled: boolean;
  rows: Map<string, RowSnapshot>;
  meetings: Map<string, MeetingSnapshot>;
}

function attendeeSet(rec: CalendarEventRecord): Set<string> {
  return new Set(rec.attendees.map((a) => a.userId));
}

/** The meetings of one series family (a master or single event plus its exceptions) as they stand. */
export function snapshotFamily(store: DemoStore, masterId: string): FamilySnapshot {
  const events = store.calendar.events;
  const master = events.get(masterId);
  const exceptions = [...events.values()].filter((e) => e.seriesId === masterId);
  const rows = new Map<string, RowSnapshot>();
  if (master) rows.set(master.id, { cancelled: master.cancelledAt !== null });
  for (const ex of exceptions) rows.set(ex.id, { cancelled: ex.cancelledAt !== null });

  const meetings = new Map<string, MeetingSnapshot>();
  const base = {
    masterId,
    masterPresent: master !== undefined,
    masterCancelled: master !== undefined && master.cancelledAt !== null,
    rows,
    meetings,
  };
  if (master) {
    const link = achillesLinkOf(master.conference);
    if (link) {
      const roster = attendeeSet(master);
      const rowAttendees = new Map<string, Set<string>>([[master.id, attendeeSet(master)]]);
      for (const ex of exceptions) {
        if (ex.cancelledAt !== null) continue;
        if (achillesLinkOf(ex.conference)?.meetingId !== link.meetingId) continue;
        const attendees = attendeeSet(ex);
        rowAttendees.set(ex.id, attendees);
        for (const userId of attendees) roster.add(userId);
      }
      meetings.set(link.meetingId, {
        meetingId: link.meetingId,
        ownerRowId: master.id,
        ownerIsMaster: true,
        isOwn: false,
        ownerCancelled: master.cancelledAt !== null,
        orgId: master.orgId,
        organizerId: master.organizerId,
        title: master.title,
        roster,
        rowAttendees,
      });
    }
  }
  for (const ex of exceptions) {
    const link = achillesLinkOf(ex.conference);
    if (!link || link.occurrenceEventId !== ex.id || meetings.has(link.meetingId)) continue;
    const attendees = attendeeSet(ex);
    meetings.set(link.meetingId, {
      meetingId: link.meetingId,
      ownerRowId: ex.id,
      ownerIsMaster: false,
      isOwn: true,
      ownerCancelled: ex.cancelledAt !== null,
      orgId: ex.orgId,
      organizerId: ex.organizerId,
      title: ex.title,
      roster: new Set(attendees),
      rowAttendees: new Map([[ex.id, attendees]]),
    });
  }
  return base;
}

/** The family snapshot for the record an event path names, or null when no such record stands. */
export function snapshotFamilyForEvent(store: DemoStore, eventId: string): FamilySnapshot | null {
  const rec = store.calendar.events.get(eventId);
  if (!rec) return null;
  return snapshotFamily(store, rec.seriesId ?? rec.id);
}

type MeetingAction = 'cancel' | 'event_cancelled' | 'sync' | 'none';

/** What one meeting of the family needs after the write; see the file header for the rules. */
function decideAction(
  after: FamilySnapshot,
  b: MeetingSnapshot | undefined,
  a: MeetingSnapshot | undefined,
): MeetingAction {
  // A whole-event or whole-series cancel (and its repeat) reaches every meeting of the family.
  if (after.masterPresent && after.masterCancelled) return 'event_cancelled';
  if (b && !a) {
    // No row of the family stores the meeting any more.
    if (b.ownerCancelled) return 'none';
    const rowAfter = after.rows.get(b.ownerRowId);
    if (b.isOwn) {
      // A reset deletes the row: `event_cancelled`, so a running call is not disconnected.
      if (!rowAfter) return 'event_cancelled';
      if (rowAfter.cancelled && !b.ownerCancelled) return 'event_cancelled';
      return 'cancel';
    }
    if (!after.masterPresent) return 'event_cancelled';
    // The master dropped or replaced the series link: the meeting ends at once.
    return 'cancel';
  }
  if (!b && a) return 'sync';
  if (!b || !a) return 'none';
  if (a.ownerCancelled && !b.ownerCancelled) {
    // Cancelling an occurrence ends its own meeting; the series meeting runs on (roster sync).
    return b.isOwn ? 'event_cancelled' : 'sync';
  }
  if (b.ownerCancelled) return 'none';
  return 'sync';
}

/**
 * Applies the difference between two snapshots of one family: terminations first, then roster
 * syncs. A sync that finds no roster or title change does nothing.
 */
export function applyFamilyDiff(store: DemoStore, before: FamilySnapshot, after: FamilySnapshot): void {
  const syncs: { b: MeetingSnapshot | undefined; a: MeetingSnapshot }[] = [];
  const meetingIds = new Set([...before.meetings.keys(), ...after.meetings.keys()]);
  for (const meetingId of meetingIds) {
    const b = before.meetings.get(meetingId);
    const a = after.meetings.get(meetingId);
    const action = decideAction(after, b, a);
    if (action === 'cancel') endEventMeeting(store, meetingId);
    else if (action === 'event_cancelled') eventCancelledMeeting(store, meetingId);
    else if (action === 'sync' && a) syncs.push({ b, a });
  }
  for (const { b, a } of syncs) syncMeetingRoster(store, b, a);
}

/**
 * Brings one meeting's participants and title to the after snapshot: people who lost their last
 * standing invitation leave (a connected one is kicked from the call, as a host removal does),
 * people newly invited to a carrying row join admitted — a host-removed person invited again is
 * admitted again. An ended or calendar-cancelled meeting is never synced.
 */
function syncMeetingRoster(store: DemoStore, b: MeetingSnapshot | undefined, a: MeetingSnapshot): void {
  const meeting = store.meetings.meetings.get(a.meetingId);
  if (!meeting || meeting.status === 'ended' || meeting.cancelledAtMs !== null) return;

  const beforeRoster = b?.roster ?? new Set<string>();
  const removals = [...beforeRoster].filter((userId) => !a.roster.has(userId));
  const additions = new Set([...a.roster].filter((userId) => !beforeRoster.has(userId)));
  // An invitation added to a carrying row counts even when the union roster already held the
  // person through another occurrence: being invited again ends a host removal.
  for (const [rowId, attendees] of a.rowAttendees) {
    const beforeAttendees = b?.rowAttendees.get(rowId) ?? new Set<string>();
    for (const userId of attendees) {
      if (!beforeAttendees.has(userId)) additions.add(userId);
    }
  }

  let changed = false;
  for (const userId of removals) {
    if (userId === meeting.hostId) continue;
    const index = meeting.participants.findIndex(
      (p) => p.userId === userId && (meeting.orgId === null || p.orgId === meeting.orgId),
    );
    if (index < 0) continue;
    const wasConnected = meeting.participants[index].connectedAtMs !== null;
    meeting.participants.splice(index, 1);
    changed = true;
    if (wasConnected) {
      const nowMs = store.meetings.nowMs();
      if (meeting.status === 'live' && !store.meetings.anyConnected(meeting)) {
        meeting.emptySinceMs = nowMs;
        meeting.reapEpoch += 1;
      }
      store.meetings.emitHostAction(meeting.id, { kind: 'kick', userId });
      store.meetings.emitRosterChange(meeting.id);
    }
  }
  for (const userId of additions) {
    if (userId === meeting.hostId || userId === a.organizerId) continue;
    const existing = meeting.participants.find(
      (p) => p.userId === userId && (meeting.orgId === null || p.orgId === meeting.orgId),
    );
    if (existing) {
      if (existing.admissionState === 'rejected') {
        existing.admissionState = 'admitted';
        changed = true;
      }
      continue;
    }
    meeting.participants.push({
      id: newCalendarId(),
      orgId: a.orgId,
      userId,
      role: 'participant',
      admissionState: 'admitted',
      livekitSid: null,
      connectedAtMs: null,
    });
    changed = true;
  }
  // The title follows the row silently: a title-only sync publishes no roster frame, as the
  // demo's attendee sync never did (meetingRosterFrames.test.ts pins this).
  const titleChanged = a.title !== b?.title;
  if (titleChanged) meeting.title = a.title;
  if (!changed && !titleChanged) return;
  meeting.updatedAt = store.nowIso();
  if (changed) publishMeetingRosterChangedToAll(store, meeting);
}
