import {
  cloneSettings,
  type HolidayKind,
  type HolidayRecord,
  newCalendarId,
  parseCalendarPathUuid,
  requireCalendarAdmin,
  requireCalendarCaller,
  toHolidayResponse,
  type WeekStart,
} from '../calendarStore';
import { parseStrictDate } from '../calendarTime';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  hasControlChars,
  jsonResponse,
  noContentResponse,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  rejectBody,
  trimWhitespace,
} from '../http';
import type { RequestContext } from './auth';
import {
  isValidTimeZone,
  validateWorkingHoursDomain,
  validateWorkingHoursShape,
} from './directoryValidate';

const MAX_HOLIDAY_NAME_LEN = 120;
const PATCH_SETTINGS_KEYS = new Set(['workingHours', 'weekStartsOn', 'defaultTimeZone']);
const CREATE_HOLIDAY_KEYS = new Set(['occursOn', 'name', 'kind']);
const PATCH_HOLIDAY_KEYS = new Set(['occursOn', 'name', 'kind']);

function encodeHolidayCursor(occursOn: string, id: string): string {
  const raw = `${occursOn}|${id}`;
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeHolidayCursor(raw: string): { occursOn: string; id: string } | null {
  try {
    const pad = raw.length % 4 === 0 ? '' : '='.repeat(4 - (raw.length % 4));
    const decoded = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const sep = decoded.indexOf('|');
    if (sep === -1) return null;
    const occursOn = decoded.slice(0, sep);
    const idRaw = decoded.slice(sep + 1);
    if (!parseStrictDate(occursOn)) return null;
    const id = parseUuid(idRaw);
    if (!id) return null;
    return { occursOn, id };
  } catch {
    return null;
  }
}

export function handleGetCalendarSettings(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const settings = ctx.store.calendar.getSettings(auth.caller.orgId);
  return jsonResponse(cloneSettings(settings), 200, ctx.requestId);
}

export async function handlePatchCalendarSettings(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can update calendar settings.');
  if (adminErr) return adminErr;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, PATCH_SETTINGS_KEYS);
  const current = ctx.store.calendar.getSettings(auth.caller.orgId);
  let nextWorkingHours = current.workingHours;
  let nextWeekStartsOn: WeekStart = current.weekStartsOn;
  let nextDefaultTimeZone = current.defaultTimeZone;

  if ('workingHours' in obj) {
    if (obj.workingHours === null) {
      errors.push(fieldError('/workingHours', 'invalid', 'workingHours cannot be null.'));
    } else {
      const shapeErrs = validateWorkingHoursShape(obj.workingHours);
      if (shapeErrs.length > 0) {
        errors.push(...shapeErrs);
      } else {
        const domain = validateWorkingHoursDomain(obj.workingHours as Record<string, unknown>);
        if (!domain.ok) {
          errors.push(...domain.errors);
        } else {
          nextWorkingHours = domain.value;
        }
      }
    }
  }

  if ('weekStartsOn' in obj) {
    if (obj.weekStartsOn === null) {
      errors.push(fieldError('/weekStartsOn', 'invalid', 'weekStartsOn cannot be null.'));
    } else if (typeof obj.weekStartsOn !== 'string') {
      errors.push(fieldError('/weekStartsOn', 'invalid_type', 'weekStartsOn must be a string.'));
    } else if (obj.weekStartsOn !== 'monday' && obj.weekStartsOn !== 'sunday') {
      errors.push(fieldError('/weekStartsOn', 'invalid', 'Use "monday" or "sunday".'));
    } else {
      nextWeekStartsOn = obj.weekStartsOn;
    }
  }

  if ('defaultTimeZone' in obj) {
    if (obj.defaultTimeZone === null) {
      errors.push(fieldError('/defaultTimeZone', 'invalid', 'defaultTimeZone cannot be null.'));
    } else if (typeof obj.defaultTimeZone !== 'string') {
      errors.push(fieldError('/defaultTimeZone', 'invalid_type', 'defaultTimeZone must be a string.'));
    } else if (!isValidTimeZone(obj.defaultTimeZone)) {
      errors.push(fieldError('/defaultTimeZone', 'invalid', 'Use an allowed IANA time zone name.'));
    } else {
      nextDefaultTimeZone = obj.defaultTimeZone;
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const updated = {
    workingHours: nextWorkingHours,
    weekStartsOn: nextWeekStartsOn,
    defaultTimeZone: nextDefaultTimeZone,
    updatedAt: ctx.store.nowIso(),
  };
  ctx.store.calendar.settingsByOrg.set(auth.caller.orgId, updated);
  ctx.store.audit(auth.caller.orgId, 'calendar.settings_updated', 'calendar_settings', auth.caller.orgId);
  return jsonResponse(cloneSettings(updated), 200, ctx.requestId);
}

export function handleListHolidays(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];

  let fromOn: string | null = null;
  if (query.invalidKeys.has('fromOn')) {
    errors.push(fieldError('fromOn', 'invalid', 'Use YYYY-MM-DD.'));
  } else if (query.values.has('fromOn')) {
    const raw = query.values.get('fromOn') ?? '';
    if (!parseStrictDate(raw)) {
      errors.push(fieldError('fromOn', 'invalid', 'Use YYYY-MM-DD.'));
    } else {
      fromOn = raw;
    }
  }

  let toOn: string | null = null;
  if (query.invalidKeys.has('toOn')) {
    errors.push(fieldError('toOn', 'invalid', 'Use YYYY-MM-DD.'));
  } else if (query.values.has('toOn')) {
    const raw = query.values.get('toOn') ?? '';
    if (!parseStrictDate(raw)) {
      errors.push(fieldError('toOn', 'invalid', 'Use YYYY-MM-DD.'));
    } else {
      toOn = raw;
    }
  }

  if (fromOn !== null && toOn !== null && toOn < fromOn) {
    errors.push(fieldError('toOn', 'invalid', 'toOn must be on or after fromOn.'));
  }

  // Parse limit using parsePageQuery (ignoring cursor there so we can decode holiday cursor ourselves)
  const queryWithoutCursor = {
    values: new Map(query.values),
    invalidKeys: new Set(query.invalidKeys),
  };
  queryWithoutCursor.values.delete('cursor');
  queryWithoutCursor.invalidKeys.delete('cursor');
  const pageRes = parsePageQuery(queryWithoutCursor, { strictDecodeKeys: ['limit'] });
  if (!pageRes.ok) {
    errors.push(...pageRes.errors);
  }

  let after: { occursOn: string; id: string } | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
  } else if (query.values.has('cursor')) {
    const decoded = decodeHolidayCursor(query.values.get('cursor') ?? '');
    if (!decoded) {
      errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    } else {
      after = decoded;
    }
  }

  if (errors.length > 0 || !pageRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const limit = pageRes.page.limit;
  const matching: HolidayRecord[] = [];
  for (const h of ctx.store.calendar.holidays.values()) {
    if (h.orgId !== auth.caller.orgId) continue;
    if (fromOn !== null && h.occursOn < fromOn) continue;
    if (toOn !== null && h.occursOn > toOn) continue;
    matching.push(h);
  }

  matching.sort((a, b) =>
    a.occursOn !== b.occursOn
      ? a.occursOn < b.occursOn
        ? -1
        : 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
  );

  const filtered = after
    ? matching.filter((h) => h.occursOn > after!.occursOn || (h.occursOn === after!.occursOn && h.id > after!.id))
    : matching;
  const hasMore = filtered.length > limit;
  const data = (hasMore ? filtered.slice(0, limit) : filtered).map(toHolidayResponse);
  const nextCursor =
    hasMore && data.length > 0
      ? encodeHolidayCursor(data[data.length - 1].occursOn, data[data.length - 1].id)
      : null;

  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

function validateHolidayFields(
  occursOnRaw: unknown,
  nameRaw: unknown,
  kindRaw: unknown,
  errors: FieldError[]
): { occursOn: string; name: string; kind: HolidayKind } | null {
  let occursOn = '';
  if (occursOnRaw === null) {
    errors.push(fieldError('/occursOn', 'invalid', 'occursOn cannot be null.'));
  } else if (typeof occursOnRaw !== 'string') {
    errors.push(fieldError('/occursOn', 'invalid_type', 'occursOn must be a string.'));
  } else if (!parseStrictDate(occursOnRaw)) {
    errors.push(fieldError('/occursOn', 'invalid', 'Use YYYY-MM-DD.'));
  } else {
    occursOn = occursOnRaw;
  }

  let name = '';
  if (nameRaw === null) {
    errors.push(fieldError('/name', 'invalid', 'name cannot be null.'));
  } else if (typeof nameRaw !== 'string') {
    errors.push(fieldError('/name', 'invalid_type', 'name must be a string.'));
  } else {
    const trimmed = trimWhitespace(nameRaw);
    if (trimmed.length === 0 || charLength(trimmed) > MAX_HOLIDAY_NAME_LEN || hasControlChars(trimmed)) {
      errors.push(fieldError('/name', 'invalid', 'Use 1 to 120 characters without control characters.'));
    } else {
      name = trimmed;
    }
  }

  let kind: HolidayKind = 'public';
  if (kindRaw === null) {
    errors.push(fieldError('/kind', 'invalid', 'kind cannot be null.'));
  } else if (typeof kindRaw !== 'string') {
    errors.push(fieldError('/kind', 'invalid_type', 'kind must be a string.'));
  } else if (kindRaw !== 'public' && kindRaw !== 'company') {
    errors.push(fieldError('/kind', 'invalid', 'Use "public" or "company".'));
  } else {
    kind = kindRaw;
  }

  return errors.length === 0 ? { occursOn, name, kind } : null;
}

export async function handleCreateHoliday(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can create holidays.');
  if (adminErr) return adminErr;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, CREATE_HOLIDAY_KEYS);
  for (const reqKey of ['occursOn', 'name', 'kind'] as const) {
    if (!(reqKey in obj)) {
      errors.push(fieldError(`/${reqKey}`, 'required', `${reqKey} is required.`));
    }
  }

  const validated = validateHolidayFields(
    'occursOn' in obj ? obj.occursOn : undefined,
    'name' in obj ? obj.name : undefined,
    'kind' in obj ? obj.kind : undefined,
    errors.length === 0 ? errors : []
  );
  // If required fields were missing, still validate any provided fields
  if (errors.length > 0) {
    const extraErrors: FieldError[] = [...errors];
    if ('occursOn' in obj) validateHolidayFields(obj.occursOn, 'ok', 'public', extraErrors);
    if ('name' in obj) validateHolidayFields('2026-01-01', obj.name, 'public', extraErrors);
    if ('kind' in obj) validateHolidayFields('2026-01-01', 'ok', obj.kind, extraErrors);
    const dedup = new Map<string, FieldError>();
    for (const e of extraErrors) {
      if (!dedup.has(e.field)) dedup.set(e.field, e);
    }
    return errorResponse('invalid_request', ctx.requestId, { errors: [...dedup.values()] });
  }

  if (!validated) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  for (const existing of ctx.store.calendar.holidays.values()) {
    if (existing.orgId === auth.caller.orgId && existing.occursOn === validated.occursOn) {
      return errorResponse('conflict', ctx.requestId, { message: 'A holiday already exists on that date.' });
    }
  }

  const now = ctx.store.nowIso();
  const record: HolidayRecord = {
    id: newCalendarId(),
    orgId: auth.caller.orgId,
    occursOn: validated.occursOn,
    name: validated.name,
    kind: validated.kind,
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.calendar.holidays.set(record.id, record);
  ctx.store.audit(auth.caller.orgId, 'calendar.holiday_created', 'holiday', record.id);
  return jsonResponse(toHolidayResponse(record), 201, ctx.requestId);
}

export async function handlePatchHoliday(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can update holidays.');
  if (adminErr) return adminErr;

  const idRes = parseCalendarPathUuid('holidayId', ctx.params.holidayId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const existing = ctx.store.calendar.holidays.get(idRes.id);
  if (!existing || existing.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  const errors: FieldError[] = collectUnknownFields(obj, PATCH_HOLIDAY_KEYS);
  const validated = validateHolidayFields(
    'occursOn' in obj ? obj.occursOn : existing.occursOn,
    'name' in obj ? obj.name : existing.name,
    'kind' in obj ? obj.kind : existing.kind,
    errors
  );

  if (errors.length > 0 || !validated) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  if (validated.occursOn !== existing.occursOn) {
    for (const other of ctx.store.calendar.holidays.values()) {
      if (other.orgId === auth.caller.orgId && other.id !== existing.id && other.occursOn === validated.occursOn) {
        return errorResponse('conflict', ctx.requestId, { message: 'A holiday already exists on that date.' });
      }
    }
  }

  if (
    validated.occursOn === existing.occursOn &&
    validated.name === existing.name &&
    validated.kind === existing.kind
  ) {
    return jsonResponse(toHolidayResponse(existing), 200, ctx.requestId);
  }

  existing.occursOn = validated.occursOn;
  existing.name = validated.name;
  existing.kind = validated.kind;
  existing.updatedAt = ctx.store.nowIso();
  ctx.store.audit(auth.caller.orgId, 'calendar.holiday_updated', 'holiday', existing.id);
  return jsonResponse(toHolidayResponse(existing), 200, ctx.requestId);
}

export function handleDeleteHoliday(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can delete holidays.');
  if (adminErr) return adminErr;

  const idRes = parseCalendarPathUuid('holidayId', ctx.params.holidayId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const existing = ctx.store.calendar.holidays.get(idRes.id);
  if (!existing || existing.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  ctx.store.calendar.holidays.delete(existing.id);
  ctx.store.audit(auth.caller.orgId, 'calendar.holiday_deleted', 'holiday', existing.id);
  return noContentResponse(ctx.requestId);
}
