// Schedule time on the demo transport: explicit private Calendar events linked to one Work item.
// Mirrors the server's Work ownership/idempotency rules and reads Calendar live for projections.
import {
  charLength,
  errorResponse,
  escapeJsonPointer,
  type FieldError,
  fieldError,
  hasControlChars,
  jsonResponse,
  trimWhitespace,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { isValidTimeZone } from '../../handlers/directoryValidate';
import {
  type ValidatedEventData,
  validateEventInput,
} from '../../handlers/calendarEventsValidate';
import { type CalendarEventRecord, newCalendarId } from '../../calendarStore';
import { MAX_DURATION_MINUTES, parseEventWallClock, parseRfc3339Instant } from '../../calendarTime';
import { instantToWallClock } from '../../../lib/zonedTime';
import { randomUuid } from '../../../lib/randomUuid';
import {
  conflict,
  denied,
  invalidField,
  missing,
  openWork,
  parsePathId,
  requireItemEdit,
  requireItemRead,
} from '../items/access';
import { readJsonBody } from '../items/bodies';
import {
  canonicalJson,
  lookupReceipt,
  readIdempotencyKey,
  replayResponse,
  storeReceipt,
} from '../items/extras';
import { paginateOffset, parsePageQuery } from './pagination';
import { compareText } from './state';
import type { WorkState } from '../state';

export interface DemoTimeBlockRow {
  id: string;
  itemId: string;
  eventId: string;
  organizerId: string;
  status: 'pending' | 'active' | 'cancelled';
  version: number;
  sourceEventVersion: number;
  operationKey: string;
  requestHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface DemoTimeBlockView {
  id: string;
  itemId: string;
  eventId: string;
  status: string;
  title: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  cancelledAt: string | null;
  version: number;
  sourceEventVersion: number;
  createdAt: string;
  updatedAt: string;
}

interface DemoTimeBlockStore {
  rows: Map<string, DemoTimeBlockRow>;
}

const storesByState = new WeakMap<WorkState, DemoTimeBlockStore>();

function timeBlockStore(state: WorkState): DemoTimeBlockStore {
  let store = storesByState.get(state);
  if (!store) {
    store = { rows: new Map() };
    storesByState.set(state, store);
  }
  return store;
}

function rowKey(organizerId: string, itemId: string, operationKey: string): string {
  return `${organizerId}\u0000${itemId}\u0000${operationKey}`;
}

function fallbackDigest(bytes: Uint8Array): Uint8Array {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + b, 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (b + i), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 + (b << (i % 24)), 0x27d4eb2f) >>> 0;
  }
  const out = new Uint8Array(32);
  let a = h1;
  let b = h2;
  let c = h3;
  let d = h4;
  for (let i = 0; i < out.length; i += 4) {
    a = (Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) + b) >>> 0;
    b = (Math.imul(b ^ (b >>> 12), 0x297a2d39) + c) >>> 0;
    c = (Math.imul(c ^ (c >>> 17), 0x1b873593) + d) >>> 0;
    d = (Math.imul(d ^ (d >>> 13), 0x85ebca6b) + a) >>> 0;
    out[i] = a & 0xff;
    out[i + 1] = b & 0xff;
    out[i + 2] = c & 0xff;
    out[i + 3] = d & 0xff;
  }
  return out;
}

async function deterministicEventId(seed: string): Promise<string> {
  const bytes = new TextEncoder().encode(seed);
  let digest: Uint8Array;
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
    } catch {
      digest = fallbackDigest(bytes);
    }
  } else {
    digest = fallbackDigest(bytes);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < out.length; i += 1) {
    let value = digest[i] ?? 0;
    if (i === 6) value = (value & 0x0f) | 0x50;
    else if (i === 8) value = (value & 0x3f) | 0x80;
    out[i] = value;
  }
  const hex = Array.from(out, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface TimeBlockInput {
  expectedVersion: number;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  title: string;
}

interface PreparedInput {
  input: TimeBlockInput;
  calendar: ValidatedEventData;
}

const BODY_KEYS = new Set(['expectedVersion', 'startsAt', 'endsAt', 'timeZone', 'title']);

function parseTimeBlockBody(
  ctx: RequestContext,
  body: Record<string, unknown>,
): { ok: true; value: PreparedInput } | { ok: false; response: Response } {
  const errors: FieldError[] = [];
  for (const key of Object.keys(body)) {
    if (!BODY_KEYS.has(key)) {
      errors.push(fieldError(`/${escapeJsonPointer(key)}`, 'unknown_field', `Unknown field "${key}".`));
    }
  }
  const rawVersion = body.expectedVersion;
  let expectedVersion = 0;
  if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion)) {
    errors.push(fieldError('/expectedVersion', 'invalid_type', 'expectedVersion must be an integer.'));
  } else if (rawVersion <= 0) {
    errors.push(fieldError('/expectedVersion', 'invalid_value', 'expectedVersion must be greater than 0.'));
  } else {
    expectedVersion = rawVersion;
  }

  const rawTitle = body.title;
  let title = '';
  if (typeof rawTitle !== 'string') {
    errors.push(fieldError('/title', 'invalid_type', 'title must be a string.'));
  } else {
    title = trimWhitespace(rawTitle);
    if (charLength(title) < 1 || charLength(title) > 200 || hasControlChars(title)) {
      errors.push(fieldError('/title', 'invalid_value', 'Use 1 to 200 characters without control characters.'));
    }
  }

  const rawTimeZone = body.timeZone;
  let timeZone = '';
  if (typeof rawTimeZone !== 'string') {
    errors.push(fieldError('/timeZone', 'invalid_type', 'timeZone must be a string.'));
  } else if (!isValidTimeZone(rawTimeZone)) {
    errors.push(fieldError('/timeZone', 'invalid_value', 'Use an allowed IANA time zone name.'));
  } else {
    timeZone = rawTimeZone;
  }

  const rawStartsAt = body.startsAt;
  const rawEndsAt = body.endsAt;
  const startMs = typeof rawStartsAt === 'string' ? parseRfc3339Instant(rawStartsAt) : null;
  const endMs = typeof rawEndsAt === 'string' ? parseRfc3339Instant(rawEndsAt) : null;
  if (typeof rawStartsAt !== 'string') {
    errors.push(fieldError('/startsAt', 'invalid_type', 'startsAt must be a string.'));
  } else if (startMs === null) {
    errors.push(fieldError('/startsAt', 'invalid_format', 'Use an RFC 3339 instant.'));
  }
  if (typeof rawEndsAt !== 'string') {
    errors.push(fieldError('/endsAt', 'invalid_type', 'endsAt must be a string.'));
  } else if (endMs === null) {
    errors.push(fieldError('/endsAt', 'invalid_format', 'Use an RFC 3339 instant.'));
  }

  let durationMinutes = 0;
  if (startMs !== null && endMs !== null) {
    const delta = endMs - startMs;
    if (delta <= 0 || delta % 60_000 !== 0) {
      errors.push(fieldError('/endsAt', 'invalid_value', 'endsAt must be a whole number of minutes after startsAt.'));
    } else {
      durationMinutes = delta / 60_000;
      if (durationMinutes < 1 || durationMinutes > MAX_DURATION_MINUTES) {
        errors.push(fieldError('/endsAt', 'invalid_value', 'Time blocks last between 1 and 10080 minutes.'));
      }
    }
  }
  if (errors.length > 0 || startMs === null || endMs === null || durationMinutes === 0) {
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors }) };
  }

  const startsAt = new Date(startMs).toISOString();
  const endsAt = new Date(endMs).toISOString();
  const startLocal = instantToWallClock(new Date(startMs), timeZone).slice(0, 19);
  if (!parseEventWallClock(startLocal)) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/startsAt', 'invalid_value', 'Use a time between 2000 and 2099.')],
      }),
    };
  }
  const validated = validateEventInput({
    title,
    layer: 'personal',
    teamId: undefined,
    kind: undefined,
    showAs: undefined,
    visibility: 'private',
    description: '',
    location: '',
    color: 'emerald',
    roomId: undefined,
    conference: undefined,
    reminderMinutes: undefined,
    agendaDocId: undefined,
    attendeeIds: [],
    isAllDay: false,
    startLocal,
    timeZone,
    durationMinutes,
    startOn: undefined,
    endOn: undefined,
  });
  if (!validated.ok) {
    const mapped = validated.errors.map((error) => {
      if (error.field === '/startLocal') return { ...error, field: '/startsAt' };
      if (error.field === '/durationMinutes') return { ...error, field: '/endsAt' };
      return error;
    });
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors: mapped }) };
  }
  if (validated.value.startAtMs !== startMs || validated.value.endAtMs !== endMs) {
    return { ok: false, response: invalidField(ctx.requestId, '/startsAt') };
  }
  return {
    ok: true,
    value: {
      input: { expectedVersion, startsAt, endsAt, timeZone, title },
      calendar: validated.value,
    },
  };
}

function viewOf(row: DemoTimeBlockRow, event: CalendarEventRecord): DemoTimeBlockView {
  return {
    id: row.id,
    itemId: row.itemId,
    eventId: row.eventId,
    status: row.status,
    title: event.title,
    startsAt: event.startAt ?? '',
    endsAt: event.endAt ?? '',
    timeZone: event.timeZone ?? '',
    cancelledAt: event.cancelledAt,
    version: row.version,
    sourceEventVersion: row.sourceEventVersion,
    createdAt: row.createdAt,
    updatedAt: event.updatedAt,
  };
}

function createEventRecord(
  orgId: string,
  userId: string,
  eventId: string,
  calendar: ValidatedEventData,
  now: string,
): CalendarEventRecord {
  return {
    id: eventId,
    orgId,
    organizerId: userId,
    layer: calendar.layer,
    teamId: calendar.teamId,
    kind: calendar.kind,
    showAs: calendar.showAs,
    visibility: calendar.visibility,
    title: calendar.title,
    description: calendar.description,
    location: calendar.location,
    color: calendar.color,
    roomId: calendar.roomId,
    conference: calendar.conference,
    agendaDocId: calendar.agendaDocId,
    isAllDay: calendar.isAllDay,
    startLocal: calendar.startLocal,
    timeZone: calendar.timeZone,
    durationMinutes: calendar.durationMinutes,
    startAt: calendar.startAt,
    endAt: calendar.endAt,
    startAtMs: calendar.startAtMs,
    endAtMs: calendar.endAtMs,
    startOn: calendar.startOn,
    endOn: calendar.endOn,
    attendees: [{ userId, rsvp: 'accepted' }],
    cancelledAt: null,
    cancelledBy: null,
    rrule: null,
    seriesId: null,
    recurrenceInstanceStart: null,
    reminderMinutes: calendar.reminderMinutes,
    slotSeq: newCalendarId(),
    createdAt: now,
    updatedAt: now,
  };
}

export async function handleCreateTimeBlock(ctx: RequestContext): Promise<Response> {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const body = await readJsonBody(ctx);
  if (!body.ok) return body.response;
  const parsed = parseTimeBlockBody(ctx, body.body);
  if (!parsed.ok) return parsed.response;
  const key = readIdempotencyKey(ctx, true);
  if (!key.ok) return key.response;
  const idem = key.key ?? '';
  const normalized = parsed.value.input;
  const route = `/work-items/${itemId.id}/time-blocks`;

  const existingReceipt = lookupReceipt(
    work.extras,
    work.caller.userId,
    'POST',
    route,
    idem,
    normalized,
  );
  if (existingReceipt.kind === 'conflict') return conflict(ctx.requestId);
  if (existingReceipt.kind === 'replay') {
    const itemRes = requireItemRead(work, itemId.id);
    if (!itemRes.ok) return itemRes.response;
    return replayResponse(existingReceipt.record, ctx.requestId);
  }
  if (work.caller.role === 'guest') return denied(ctx.requestId);

  const store = timeBlockStore(work.state);
  const mapKey = rowKey(work.caller.userId, itemId.id, idem);
  const existingRow = store.rows.get(mapKey);
  if (existingRow) {
    if (existingRow.requestHash !== canonicalJson(normalized)) return conflict(ctx.requestId);
    const itemRes = requireItemRead(work, itemId.id);
    if (!itemRes.ok) return itemRes.response;
    const event = ctx.store.calendar.events.get(existingRow.eventId);
    if (
      !event ||
      event.orgId !== work.caller.orgId ||
      event.organizerId !== work.caller.userId
    ) {
      return missing(ctx.requestId);
    }
    const view = viewOf(existingRow, event);
    storeReceipt(work.extras, work.caller.userId, 'POST', route, idem, normalized, 201, view);
    return jsonResponse(view, 201, ctx.requestId);
  }

  const itemRes = requireItemEdit(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;
  const item = itemRes.item;
  if (item.isArchived || item.version !== normalized.expectedVersion) {
    return conflict(ctx.requestId);
  }

  const eventId = await deterministicEventId(
    `work-time-block\u0000${work.caller.orgId}\u0000${work.caller.userId}\u0000${itemId.id}\u0000${idem}`,
  );
  // A concurrent identical retry may have finished while the digest resolved.
  const racedReceipt = lookupReceipt(
    work.extras,
    work.caller.userId,
    'POST',
    route,
    idem,
    normalized,
  );
  if (racedReceipt.kind === 'conflict') return conflict(ctx.requestId);
  if (racedReceipt.kind === 'replay') {
    const racedItem = requireItemRead(work, itemId.id);
    if (!racedItem.ok) return racedItem.response;
    return replayResponse(racedReceipt.record, ctx.requestId);
  }
  const racedRow = store.rows.get(mapKey);
  if (racedRow) {
    if (racedRow.requestHash !== canonicalJson(normalized)) return conflict(ctx.requestId);
    const racedItem = requireItemRead(work, itemId.id);
    if (!racedItem.ok) return racedItem.response;
    const racedEvent = ctx.store.calendar.events.get(racedRow.eventId);
    if (
      !racedEvent ||
      racedEvent.orgId !== work.caller.orgId ||
      racedEvent.organizerId !== work.caller.userId
    ) {
      return missing(ctx.requestId);
    }
    const racedView = viewOf(racedRow, racedEvent);
    storeReceipt(work.extras, work.caller.userId, 'POST', route, idem, normalized, 201, racedView);
    return jsonResponse(racedView, 201, ctx.requestId);
  }

  let event = ctx.store.calendar.events.get(eventId);
  const now = ctx.store.nowIso();
  if (event) {
    if (event.orgId !== work.caller.orgId || event.organizerId !== work.caller.userId) {
      return conflict(ctx.requestId);
    }
  } else {
    event = createEventRecord(work.caller.orgId, work.caller.userId, eventId, parsed.value.calendar, now);
    ctx.store.calendar.events.set(eventId, event);
    ctx.store.audit(work.caller.orgId, 'calendar.event_created', 'calendar_event', eventId);
  }

  const row: DemoTimeBlockRow = {
    id: randomUuid(),
    itemId: itemId.id,
    eventId,
    organizerId: work.caller.userId,
    status: event.cancelledAt !== null ? 'cancelled' : 'active',
    version: 1,
    sourceEventVersion: 1,
    operationKey: idem,
    requestHash: canonicalJson(normalized),
    createdAt: now,
    updatedAt: now,
  };
  store.rows.set(mapKey, row);
  ctx.store.audit(work.caller.orgId, 'work.time_block_scheduled', 'work_time_block', row.id, {
    itemId: itemId.id,
    eventId,
  });
  const view = viewOf(row, event);
  storeReceipt(work.extras, work.caller.userId, 'POST', route, idem, normalized, 201, view);
  return jsonResponse(view, 201, ctx.requestId);
}

export function handleListTimeBlocks(ctx: RequestContext): Response {
  const opened = openWork(ctx);
  if (!opened.ok) return opened.response;
  const work = opened.work;
  const itemId = parsePathId(ctx, 'itemId');
  if (!itemId.ok) return itemId.response;
  const parsed = parsePageQuery(ctx);
  if (!parsed.ok) return parsed.response;
  const itemRes = requireItemRead(work, itemId.id);
  if (!itemRes.ok) return itemRes.response;

  const store = timeBlockStore(work.state);
  const rows = [...store.rows.values()]
    .filter(
      (row) =>
        row.itemId === itemId.id &&
        row.organizerId === work.caller.userId &&
        row.status !== 'pending',
    )
    .sort((a, b) => {
      const created = compareText(a.createdAt, b.createdAt);
      return created !== 0 ? created : compareText(a.id, b.id);
    });
  const views: DemoTimeBlockView[] = [];
  for (const row of rows) {
    const event = ctx.store.calendar.events.get(row.eventId);
    if (
      !event ||
      event.orgId !== work.caller.orgId ||
      event.organizerId !== work.caller.userId
    ) {
      continue;
    }
    const status = event.cancelledAt !== null ? 'cancelled' : 'active';
    if (row.status !== status) {
      row.status = status;
      row.version += 1;
      row.sourceEventVersion += 1;
      row.updatedAt = ctx.store.nowIso();
      if (status === 'cancelled') {
        ctx.store.audit(work.caller.orgId, 'work.time_block_cancelled', 'work_time_block', row.id, {
          eventId: row.eventId,
        });
      }
    }
    views.push(viewOf(row, event));
  }
  const page = paginateOffset(views, parsed.query.page, ctx.requestId);
  if (!page.ok) return page.response;
  return jsonResponse({ data: page.data, nextCursor: page.nextCursor }, 200, ctx.requestId);
}
