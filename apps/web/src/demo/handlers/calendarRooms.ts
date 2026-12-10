import {
  newCalendarId,
  parseCalendarPathUuid,
  requireCalendarAdmin,
  requireCalendarCaller,
  type RoomColor,
  type RoomRecord,
  toRoomResponse,
} from '../calendarStore';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  hasControlChars,
  jsonResponse,
  paginate,
  parsePageQuery,
  parseRawQuery,
  readJsonObject,
  rejectBody,
  trimWhitespace,
} from '../http';
import type { RequestContext } from './auth';

const MAX_ROOM_NAME_LEN = 120;
const MAX_ROOM_FLOOR_LEN = 80;
const MAX_ROOM_CAPACITY = 1000;
const MAX_EQUIPMENT_ITEMS = 20;
const MAX_EQUIPMENT_ITEM_LEN = 60;
const MAX_ROOM_NOTES_LEN = 500;
const ROOM_COLORS = new Set<string>(['blue', 'emerald', 'amber', 'sky']);

const CREATE_ROOM_KEYS = new Set([
  'name',
  'floor',
  'capacity',
  'equipment',
  'color',
  'isApprovalRequired',
  'notes',
]);
const PATCH_ROOM_KEYS = new Set([
  'name',
  'floor',
  'capacity',
  'equipment',
  'color',
  'isApprovalRequired',
  'notes',
]);

export function handleListRooms(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];

  let includeArchived = false;
  if (query.invalidKeys.has('includeArchived')) {
    errors.push(fieldError('includeArchived', 'invalid', 'Use "true" or "false".'));
  } else if (query.values.has('includeArchived')) {
    const raw = query.values.get('includeArchived') ?? '';
    if (raw === 'true') includeArchived = true;
    else if (raw === 'false') includeArchived = false;
    else errors.push(fieldError('includeArchived', 'invalid', 'Use "true" or "false".'));
  }

  const pageRes = parsePageQuery(query, { strictDecodeKeys: ['limit', 'cursor'] });
  if (!pageRes.ok) {
    errors.push(...pageRes.errors);
  }

  if (errors.length > 0 || !pageRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const matching: RoomRecord[] = [];
  for (const room of ctx.store.calendar.rooms.values()) {
    if (room.orgId !== auth.caller.orgId) continue;
    if (!includeArchived && room.archivedAt !== null) continue;
    matching.push(room);
  }

  const page = paginate(matching, (r) => r.id, pageRes.page);
  return jsonResponse(
    { data: page.data.map((r) => toRoomResponse(r, ctx.store.calendar)), nextCursor: page.nextCursor },
    200,
    ctx.requestId
  );
}

export function handleGetRoom(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;

  const idRes = parseCalendarPathUuid('roomId', ctx.params.roomId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const room = ctx.store.calendar.rooms.get(idRes.id);
  if (!room || room.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
}

interface ValidatedRoomFields {
  name: string;
  floor: string;
  capacity: number;
  equipment: string[];
  color: RoomColor;
  isApprovalRequired: boolean;
  notes: string;
}

function validateRoomFields(
  raw: {
    name: unknown;
    floor: unknown;
    capacity: unknown;
    equipment: unknown;
    color: unknown;
    isApprovalRequired: unknown;
    notes: unknown;
  },
  errors: FieldError[]
): ValidatedRoomFields | null {
  let name = '';
  if (raw.name === null) {
    errors.push(fieldError('/name', 'invalid', 'name cannot be null.'));
  } else if (typeof raw.name !== 'string') {
    errors.push(fieldError('/name', 'invalid_type', 'name must be a string.'));
  } else {
    const trimmed = trimWhitespace(raw.name);
    if (trimmed.length === 0 || charLength(trimmed) > MAX_ROOM_NAME_LEN || hasControlChars(trimmed)) {
      errors.push(fieldError('/name', 'invalid', 'Use 1 to 120 characters without control characters.'));
    } else {
      name = trimmed;
    }
  }

  let floor = '';
  if (raw.floor === null) {
    errors.push(fieldError('/floor', 'invalid', 'floor cannot be null.'));
  } else if (raw.floor !== undefined) {
    if (typeof raw.floor !== 'string') {
      errors.push(fieldError('/floor', 'invalid_type', 'floor must be a string.'));
    } else {
      const trimmed = trimWhitespace(raw.floor);
      if (charLength(trimmed) > MAX_ROOM_FLOOR_LEN || hasControlChars(trimmed)) {
        errors.push(fieldError('/floor', 'invalid', 'Use at most 80 characters without control characters.'));
      } else {
        floor = trimmed;
      }
    }
  }

  let capacity = 0;
  if (raw.capacity === null) {
    errors.push(fieldError('/capacity', 'invalid', 'capacity cannot be null.'));
  } else if (typeof raw.capacity !== 'number' || !Number.isInteger(raw.capacity)) {
    errors.push(fieldError('/capacity', 'invalid_type', 'capacity must be an integer.'));
  } else if (raw.capacity < 1 || raw.capacity > MAX_ROOM_CAPACITY) {
    errors.push(fieldError('/capacity', 'invalid', 'Use an integer from 1 to 1000.'));
  } else {
    capacity = raw.capacity;
  }

  let equipment: string[] = [];
  if (raw.equipment === null) {
    errors.push(fieldError('/equipment', 'invalid', 'equipment cannot be null.'));
  } else if (raw.equipment !== undefined) {
    if (!Array.isArray(raw.equipment) || raw.equipment.some((item) => typeof item !== 'string')) {
      errors.push(fieldError('/equipment', 'invalid_type', 'equipment must be an array of strings.'));
    } else if (raw.equipment.length > MAX_EQUIPMENT_ITEMS) {
      errors.push(fieldError('/equipment', 'invalid', 'Use at most 20 equipment items.'));
    } else {
      const cleaned: string[] = [];
      const seen = new Set<string>();
      let bad = false;
      for (const item of raw.equipment as string[]) {
        const trimmed = trimWhitespace(item);
        const lower = trimmed.toLowerCase();
        if (
          trimmed.length === 0 ||
          charLength(trimmed) > MAX_EQUIPMENT_ITEM_LEN ||
          hasControlChars(trimmed) ||
          seen.has(lower)
        ) {
          bad = true;
          break;
        }
        seen.add(lower);
        cleaned.push(trimmed);
      }
      if (bad) {
        errors.push(fieldError('/equipment', 'invalid', 'Use unique non-empty items up to 60 characters.'));
      } else {
        equipment = cleaned;
      }
    }
  }

  let color: RoomColor = 'blue';
  if (raw.color === null) {
    errors.push(fieldError('/color', 'invalid', 'color cannot be null.'));
  } else if (raw.color !== undefined) {
    if (typeof raw.color !== 'string') {
      errors.push(fieldError('/color', 'invalid_type', 'color must be a string.'));
    } else if (!ROOM_COLORS.has(raw.color)) {
      errors.push(fieldError('/color', 'invalid', 'Use "blue", "emerald", "amber", or "sky".'));
    } else {
      color = raw.color as RoomColor;
    }
  }

  let isApprovalRequired = false;
  if (raw.isApprovalRequired === null) {
    errors.push(fieldError('/isApprovalRequired', 'invalid', 'isApprovalRequired cannot be null.'));
  } else if (raw.isApprovalRequired !== undefined) {
    if (typeof raw.isApprovalRequired !== 'boolean') {
      errors.push(fieldError('/isApprovalRequired', 'invalid_type', 'isApprovalRequired must be a boolean.'));
    } else {
      isApprovalRequired = raw.isApprovalRequired;
    }
  }

  let notes = '';
  if (raw.notes === null) {
    errors.push(fieldError('/notes', 'invalid', 'notes cannot be null.'));
  } else if (raw.notes !== undefined) {
    if (typeof raw.notes !== 'string') {
      errors.push(fieldError('/notes', 'invalid_type', 'notes must be a string.'));
    } else {
      const trimmed = trimWhitespace(raw.notes);
      if (charLength(trimmed) > MAX_ROOM_NOTES_LEN || hasControlChars(trimmed)) {
        errors.push(fieldError('/notes', 'invalid', 'Use at most 500 characters without control characters.'));
      } else {
        notes = trimmed;
      }
    }
  }

  return errors.length === 0 ? { name, floor, capacity, equipment, color, isApprovalRequired, notes } : null;
}

function hasActiveRoomNameConflict(ctx: RequestContext, orgId: string, name: string, excludeId?: string): boolean {
  const lower = name.toLowerCase();
  for (const room of ctx.store.calendar.rooms.values()) {
    if (room.orgId !== orgId || room.archivedAt !== null) continue;
    if (excludeId && room.id === excludeId) continue;
    if (room.name.toLowerCase() === lower) return true;
  }
  return false;
}

export async function handleCreateRoom(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can create rooms.');
  if (adminErr) return adminErr;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, CREATE_ROOM_KEYS);
  if (!('name' in obj)) {
    errors.push(fieldError('/name', 'required', 'name is required.'));
  }
  if (!('capacity' in obj)) {
    errors.push(fieldError('/capacity', 'required', 'capacity is required.'));
  }

  const valErrors: FieldError[] = [];
  const validated = validateRoomFields(
    {
      name: 'name' in obj ? obj.name : 'ok',
      floor: obj.floor,
      capacity: 'capacity' in obj ? obj.capacity : 1,
      equipment: obj.equipment,
      color: obj.color,
      isApprovalRequired: obj.isApprovalRequired,
      notes: obj.notes,
    },
    valErrors
  );

  const combined = new Map<string, FieldError>();
  for (const e of [...errors, ...valErrors]) {
    if (!combined.has(e.field)) combined.set(e.field, e);
  }
  if (combined.size > 0 || !validated) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [...combined.values()] });
  }

  if (hasActiveRoomNameConflict(ctx, auth.caller.orgId, validated.name)) {
    return errorResponse('conflict', ctx.requestId, { message: 'An active room with that name already exists.' });
  }

  const now = ctx.store.nowIso();
  const room: RoomRecord = {
    id: newCalendarId(),
    orgId: auth.caller.orgId,
    name: validated.name,
    floor: validated.floor,
    capacity: validated.capacity,
    equipment: validated.equipment,
    color: validated.color,
    isApprovalRequired: validated.isApprovalRequired,
    notes: validated.notes,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.calendar.rooms.set(room.id, room);
  ctx.store.audit(auth.caller.orgId, 'calendar.room_created', 'meeting_room', room.id);
  return jsonResponse(toRoomResponse(room, ctx.store.calendar), 201, ctx.requestId);
}

export async function handlePatchRoom(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can update rooms.');
  if (adminErr) return adminErr;

  const idRes = parseCalendarPathUuid('roomId', ctx.params.roomId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const room = ctx.store.calendar.rooms.get(idRes.id);
  if (!room || room.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  const errors: FieldError[] = collectUnknownFields(obj, PATCH_ROOM_KEYS);
  const validated = validateRoomFields(
    {
      name: 'name' in obj ? obj.name : room.name,
      floor: 'floor' in obj ? obj.floor : room.floor,
      capacity: 'capacity' in obj ? obj.capacity : room.capacity,
      equipment: 'equipment' in obj ? obj.equipment : room.equipment,
      color: 'color' in obj ? obj.color : room.color,
      isApprovalRequired: 'isApprovalRequired' in obj ? obj.isApprovalRequired : room.isApprovalRequired,
      notes: 'notes' in obj ? obj.notes : room.notes,
    },
    errors
  );

  if (errors.length > 0 || !validated) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  if (room.archivedAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Archived rooms cannot be updated.' });
  }

  if (hasActiveRoomNameConflict(ctx, auth.caller.orgId, validated.name, room.id)) {
    return errorResponse('conflict', ctx.requestId, { message: 'An active room with that name already exists.' });
  }

  const unchanged =
    validated.name === room.name &&
    validated.floor === room.floor &&
    validated.capacity === room.capacity &&
    validated.color === room.color &&
    validated.isApprovalRequired === room.isApprovalRequired &&
    validated.notes === room.notes &&
    validated.equipment.length === room.equipment.length &&
    validated.equipment.every((v, i) => v === room.equipment[i]);

  if (unchanged) {
    return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
  }

  room.name = validated.name;
  room.floor = validated.floor;
  room.capacity = validated.capacity;
  room.equipment = validated.equipment;
  room.color = validated.color;
  room.isApprovalRequired = validated.isApprovalRequired;
  room.notes = validated.notes;
  room.updatedAt = ctx.store.nowIso();
  ctx.store.audit(auth.caller.orgId, 'calendar.room_updated', 'meeting_room', room.id);
  return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
}

export function handleArchiveRoom(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can archive rooms.');
  if (adminErr) return adminErr;

  const idRes = parseCalendarPathUuid('roomId', ctx.params.roomId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const room = ctx.store.calendar.rooms.get(idRes.id);
  if (!room || room.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  if (room.archivedAt !== null) {
    return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
  }

  const now = ctx.store.nowIso();
  room.archivedAt = now;
  room.updatedAt = now;
  ctx.store.audit(auth.caller.orgId, 'calendar.room_archived', 'meeting_room', room.id);
  return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
}

export function handleUnarchiveRoom(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, 'Only org owners or admins can unarchive rooms.');
  if (adminErr) return adminErr;

  const idRes = parseCalendarPathUuid('roomId', ctx.params.roomId);
  if (!idRes.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] });
  }

  const room = ctx.store.calendar.rooms.get(idRes.id);
  if (!room || room.orgId !== auth.caller.orgId) {
    return errorResponse('not_found', ctx.requestId);
  }

  if (room.archivedAt === null) {
    return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
  }

  if (hasActiveRoomNameConflict(ctx, auth.caller.orgId, room.name, room.id)) {
    return errorResponse('conflict', ctx.requestId, { message: 'An active room with that name already exists.' });
  }

  room.archivedAt = null;
  room.updatedAt = ctx.store.nowIso();
  ctx.store.audit(auth.caller.orgId, 'calendar.room_unarchived', 'meeting_room', room.id);
  return jsonResponse(toRoomResponse(room, ctx.store.calendar), 200, ctx.requestId);
}
