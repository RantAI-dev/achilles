// POST /v1/meetings/{id}/participants: the host adds people of the org to a meeting after it exists.
// Checks run in the server's order (plan W3-30, "Behaviour"): path id, body, field validation, participant,
// host, then membership of each id, call, calendar-linked, ended, the 100-row cap, and only then the writes.
import { randomUuid } from '../../lib/randomUuid';
import { publishTo } from '../callsEvents';
import { syncRunningSession } from '../meetingSessions';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseUuid,
  readJsonObject,
} from '../http';
import type { MeetingRecord } from '../meetingsStore';
import type { DemoStore } from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { requireHostParticipant, toMeetingDetailResponse } from './meetings';

const MAX_ADDED_IDS = 99;
/** The calendar attendee limit plus the host: a meeting never holds more rows than this. */
const MAX_MEETING_ROWS = 100;
const ADD_KEYS = new Set(['userIds']);
/** Rows that already hold a seat; a `rejected` row does not, and a re-invite moves it back. */
const SEATED_STATES = new Set(['admitted', 'pending', 'waiting']);

interface InviteeId {
  index: number;
  userId: string;
}

type ParsedUserIds = { ok: true; invitees: InviteeId[] } | { ok: false; errors: FieldError[] };

/** The body rules of the create route, applied to `/userIds`: 1 to 99 distinct uuids, not the caller. */
function parseUserIds(raw: unknown, callerId: string): ParsedUserIds {
  if (raw === undefined) {
    return { ok: false, errors: [fieldError('/userIds', 'required', 'userIds is required.')] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, errors: [fieldError('/userIds', 'invalid_type', 'userIds must be an array.')] };
  }
  if (raw.length === 0) {
    return { ok: false, errors: [fieldError('/userIds', 'required', 'At least one person is required.')] };
  }
  const errors: FieldError[] = [];
  // Like the server, the length error does not stop the item checks: both doors list every bad item.
  if (raw.length > MAX_ADDED_IDS) {
    errors.push(fieldError('/userIds', 'too_many_items', 'At most 99 people may be added at once.'));
  }
  const seen = new Set<string>();
  const invitees: InviteeId[] = [];
  raw.forEach((item, index) => {
    const ptr = `/userIds/${index}`;
    const userId = typeof item === 'string' ? parseUuid(item) : null;
    if (!userId) {
      errors.push(fieldError(ptr, 'invalid_uuid', 'Must be a valid UUID.'));
      return;
    }
    if (userId === callerId) {
      errors.push(fieldError(ptr, 'invalid', 'Cannot add yourself to a meeting.'));
      return;
    }
    if (seen.has(userId)) {
      errors.push(fieldError(ptr, 'duplicate', 'Duplicate participant id.'));
      return;
    }
    seen.add(userId);
    invitees.push({ index, userId });
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, invitees };
}

/** The same rule as the create route: an active membership of the caller's org, guests included. */
function isActiveOrgMember(store: DemoStore, orgId: string, userId: string): boolean {
  const user = store.users.get(userId);
  const membership = store.findMembership(orgId, userId);
  return Boolean(user && membership && user.status === 'active' && membership.deactivatedAt === null);
}

/** One `meeting_invited` notification per added person, written as the server's calls source writes it. */
function notifyInvited(store: DemoStore, meeting: MeetingRecord, orgId: string, userId: string, inviterId: string): void {
  store.notifications.ingestDraft(store, {
    recipientOrgId: orgId,
    recipientUserId: userId,
    kind: 'meeting_invited',
    source: 'calls',
    actorId: inviterId,
    target: { type: 'meeting', id: meeting.id, parentId: null },
    preview: meeting.title,
    // The server keys each invite by its outbox event, so a re-invite after a kick notifies again.
    groupKey: `${meeting.id}:${randomUuid()}`,
    groupSeq: null,
    once: true,
  });
}

/** `meeting.roster_changed` to every seated participant but the actor, as the server's targeted delivery. */
function publishRosterChanged(store: DemoStore, meeting: MeetingRecord, actorId: string): void {
  for (const p of meeting.participants) {
    if (p.userId === actorId || !SEATED_STATES.has(p.admissionState)) continue;
    publishTo(store, p.orgId, p.userId, 'meeting.roster_changed', { meetingId: meeting.id });
  }
}

/** Seats the invitees. Returns the ids that were added or re-invited; a seated invitee is skipped. */
function seatInvitees(
  meeting: MeetingRecord,
  caller: CallerContext,
  invitees: readonly InviteeId[]
): string[] {
  const seatState = meeting.isLobbyEnabled ? 'pending' : 'admitted';
  const changed: string[] = [];
  for (const { userId } of invitees) {
    const row = meeting.participants.find((p) => p.orgId === caller.orgId && p.userId === userId);
    if (row) {
      // Kick and deny keep the row and its tuple, so a rejected person is re-invited in place.
      if (row.admissionState !== 'rejected') continue;
      row.admissionState = seatState;
    } else {
      meeting.participants.push({
        id: randomUuid(),
        orgId: caller.orgId,
        userId,
        role: 'participant',
        admissionState: seatState,
        livekitSid: null,
        connectedAtMs: null,
        sessions: new Map(),
      });
    }
    changed.push(userId);
  }
  return changed;
}

export async function handleAddParticipants(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  if (!parseUuid(ctx.params.id)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const body = await readJsonObject(ctx.init.body);
  if (!body) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const unknown = collectUnknownFields(body, ADD_KEYS);
  if (unknown.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: unknown });
  }

  const parsed = parseUserIds(body.userIds, caller.userId);
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const found = requireHostParticipant(ctx, caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  const notMembers = parsed.invitees
    .filter(({ userId }) => !isActiveOrgMember(ctx.store, caller.orgId, userId))
    .map(({ index }) =>
      fieldError(`/userIds/${index}`, 'not_found', 'User is not an active member of this organization.')
    );
  if (notMembers.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: notMembers });
  }

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.calendarEventId !== null) return errorResponse('meeting_managed_by_calendar', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);

  // Every row counts toward the cap, rejected ones included; an id that already has a row adds nothing.
  const newRows = parsed.invitees.filter(
    ({ userId }) => !meeting.participants.some((p) => p.orgId === caller.orgId && p.userId === userId)
  ).length;
  if (meeting.participants.length + newRows > MAX_MEETING_ROWS) {
    return errorResponse('meeting_participant_limit_reached', ctx.requestId);
  }

  const changed = seatInvitees(meeting, caller, parsed.invitees);
  if (changed.length === 0) {
    return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, caller.userId), 200, ctx.requestId);
  }

  syncRunningSession(meeting);
  meeting.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'meeting.participants_added', 'meeting', meeting.id, { userIds: changed });
  for (const userId of changed) {
    notifyInvited(ctx.store, meeting, caller.orgId, userId, caller.userId);
  }
  publishRosterChanged(ctx.store, meeting, caller.userId);

  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, caller.userId), 200, ctx.requestId);
}
