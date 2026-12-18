// Room photos and videos (W3-24). Rules and codes match the server's room media routes
// (crates/achilles-server/src/calendar/room_media.rs). The room guest guard runs in transport.ts before
// these handlers, so a guest never reaches them.
import {
  newCalendarId,
  parseCalendarPathUuid,
  requireCalendarAdmin,
  requireCalendarCaller,
  type RoomRecord,
} from '../calendarStore';
import {
  coverMediaIdFor,
  mediaItemsForRoom,
  renumberMedia,
  type RoomMediaRecord,
  toRoomMediaResponse,
} from '../calendarRoomMediaStore';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  rejectBody,
} from '../http';
import { MAX_ROOM_IMAGE_BYTES, MAX_ROOM_MEDIA, MAX_ROOM_VIDEO_BYTES, roomMediaKindOf } from '../../lib/roomMediaLimits';
import type { RequestContext } from './auth';
import { issueDemoBlobDownload } from './blobs';

const ADD_KEYS = new Set(['blobId', 'thumbnailBlobId']);
// The server's limit for the small copy (MAX_THUMBNAIL_BYTES in achilles-calendar).
const MAX_THUMBNAIL_BYTES = 262_144;
const REORDER_KEYS = new Set(['mediaIds']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const ADMIN_MESSAGE = 'Only org owners or admins can change room photos and videos.';

interface Cursor {
  position: number;
  id: string;
}

function encodeCursor(item: RoomMediaRecord): string {
  return btoa(`${item.position}:${item.id}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(raw: string): Cursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
  let text: string;
  try {
    text = atob(padded);
  } catch {
    return null;
  }
  const match = /^(\d+):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(text);
  if (!match) return null;
  return { position: Number(match[1]), id: match[2] };
}

function roomIdFor(ctx: RequestContext): { ok: true; id: string } | { ok: false; response: Response } {
  const idRes = parseCalendarPathUuid('roomId', ctx.params.roomId);
  if (!idRes.ok) {
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] }) };
  }
  return { ok: true, id: idRes.id };
}

function roomById(ctx: RequestContext, orgId: string, roomId: string): RoomRecord | null {
  const room = ctx.store.calendar.rooms.get(roomId);
  return room && room.orgId === orgId ? room : null;
}

function roomFor(
  ctx: RequestContext,
  orgId: string
): { ok: true; room: RoomRecord } | { ok: false; response: Response } {
  const idRes = roomIdFor(ctx);
  if (!idRes.ok) return idRes;
  const room = roomById(ctx, orgId, idRes.id);
  if (!room) return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  return { ok: true, room };
}

function mediaFor(
  ctx: RequestContext,
  orgId: string,
  roomId: string
): { ok: true; item: RoomMediaRecord } | { ok: false; response: Response } {
  const idRes = parseCalendarPathUuid('mediaId', ctx.params.mediaId);
  if (!idRes.ok) {
    return { ok: false, response: errorResponse('invalid_request', ctx.requestId, { errors: [idRes.error] }) };
  }
  const item = ctx.store.calendar.roomMedia.get(idRes.id);
  if (!item || item.roomId !== roomId || item.orgId !== orgId) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }
  return { ok: true, item };
}

export function handleListRoomMedia(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const roomRes = roomFor(ctx, auth.caller.orgId);
  if (!roomRes.ok) return roomRes.response;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];
  let limit = DEFAULT_LIMIT;
  if (query.invalidKeys.has('limit')) {
    errors.push(fieldError('limit', 'invalid', 'Use an integer of at least 1.'));
  } else if (query.values.has('limit')) {
    const raw = query.values.get('limit') ?? '';
    if (!/^\d+$/.test(raw) || Number(raw) < 1) {
      errors.push(fieldError('limit', 'invalid', 'Use an integer of at least 1.'));
    } else {
      limit = Math.min(Number(raw), MAX_LIMIT);
    }
  }
  let after: Cursor | null = null;
  if (query.values.has('cursor')) {
    after = decodeCursor(query.values.get('cursor') ?? '');
    if (!after) errors.push(fieldError('cursor', 'invalid', 'The cursor is not valid.'));
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const items = mediaItemsForRoom(ctx.store.calendar, roomRes.room.id);
  const rest = after
    ? items.filter((i) => i.position > after.position || (i.position === after.position && i.id > after.id))
    : items;
  const page = rest.slice(0, limit);
  const cover = coverMediaIdFor(items);
  const nextCursor = rest.length > page.length && page.length > 0 ? encodeCursor(page[page.length - 1]) : null;
  return jsonResponse(
    { data: page.map((i) => toRoomMediaResponse(i, cover)), nextCursor },
    200,
    ctx.requestId
  );
}

export async function handleAttachRoomMedia(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, ADMIN_MESSAGE);
  if (adminErr) return adminErr;
  // Same order as the server: path, body, blob owner, then the room, so a bad request is 400 before 404.
  const roomIdRes = roomIdFor(ctx);
  if (!roomIdRes.ok) return roomIdRes.response;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, ADD_KEYS);
  let blobId = '';
  if (!('blobId' in obj)) {
    errors.push(fieldError('/blobId', 'required', 'blobId is required.'));
  } else if (typeof obj.blobId !== 'string' || parseUuid(obj.blobId) === null) {
    errors.push(fieldError('/blobId', 'invalid_format', 'Must be a valid UUID.'));
  } else {
    blobId = parseUuid(obj.blobId) ?? '';
  }
  // Absent or null means no thumbnail.
  let thumbnailBlobId: string | null = null;
  if (obj.thumbnailBlobId !== undefined && obj.thumbnailBlobId !== null) {
    if (typeof obj.thumbnailBlobId !== 'string' || parseUuid(obj.thumbnailBlobId) === null) {
      errors.push(fieldError('/thumbnailBlobId', 'invalid_format', 'Must be a valid UUID.'));
    } else {
      thumbnailBlobId = parseUuid(obj.thumbnailBlobId);
    }
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  // The uploader only: an admin cannot publish another member's chat attachment to the org.
  // The server checks this in the handler before the service's archived, limit, type, size,
  // duplicate order, so an archived room with another user's blob answers 404 in both.
  const blob = ctx.store.chat.blobs.get(blobId);
  if (!blob || blob.orgId !== auth.caller.orgId || blob.ownerUserId !== auth.caller.userId) {
    return errorResponse('not_found', ctx.requestId);
  }
  const thumbnail = thumbnailBlobId === null ? null : ctx.store.chat.blobs.get(thumbnailBlobId);
  if (thumbnailBlobId !== null && (!thumbnail || thumbnail.orgId !== auth.caller.orgId || thumbnail.ownerUserId !== auth.caller.userId)) {
    return errorResponse('not_found', ctx.requestId);
  }
  if (thumbnailBlobId !== null && thumbnailBlobId === blobId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/thumbnailBlobId', 'invalid', 'The thumbnail must be a different upload from the photo.')],
    });
  }

  const room = roomById(ctx, auth.caller.orgId, roomIdRes.id);
  if (!room) return errorResponse('not_found', ctx.requestId);
  if (room.archivedAt !== null) {
    return errorResponse('conflict', ctx.requestId, { message: 'Archived rooms cannot take new photos or videos.' });
  }

  const current = mediaItemsForRoom(ctx.store.calendar, room.id);
  if (current.length >= MAX_ROOM_MEDIA) {
    return errorResponse('room_media_limit_reached', ctx.requestId);
  }

  // The type comes from the bytes, and the stored object is served with the declared type, so both must agree.
  const detected = blob.detectedType;
  const kind = detected === null ? null : roomMediaKindOf(detected);
  if (blob.status !== 'ready' || kind === null || blob.contentType !== detected) {
    return errorResponse('unsupported_media_type', ctx.requestId);
  }
  const sizeLimit = kind === 'image' ? MAX_ROOM_IMAGE_BYTES : MAX_ROOM_VIDEO_BYTES;
  if (blob.sizeBytes > sizeLimit) {
    return errorResponse('payload_too_large', ctx.requestId);
  }
  if (thumbnail && thumbnailBlobId !== null) {
    if (kind === 'video') {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/thumbnailBlobId', 'invalid', 'A video cannot have a thumbnail.')],
      });
    }
    // The thumbnail is checked like the photo: ready, an image type equal to its declared type, and small.
    const thumbKind = thumbnail.detectedType === null ? null : roomMediaKindOf(thumbnail.detectedType);
    if (thumbnail.status !== 'ready' || thumbKind !== 'image' || thumbnail.contentType !== thumbnail.detectedType) {
      return errorResponse('unsupported_media_type', ctx.requestId);
    }
    if (thumbnail.sizeBytes > MAX_THUMBNAIL_BYTES) {
      return errorResponse('payload_too_large', ctx.requestId);
    }
  }

  if (current.some((i) => i.blobId === blobId)) {
    return errorResponse('conflict', ctx.requestId, { message: 'That photo or video is already in this room.' });
  }

  const now = ctx.store.nowIso();
  const item: RoomMediaRecord = {
    id: newCalendarId(),
    orgId: auth.caller.orgId,
    roomId: room.id,
    blobId,
    thumbnailBlobId,
    kind,
    contentType: blob.contentType,
    sizeBytes: blob.sizeBytes,
    position: current.length,
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.calendar.roomMedia.set(item.id, item);
  ctx.store.audit(auth.caller.orgId, 'calendar.room_media_added', 'meeting_room', room.id);
  const cover = coverMediaIdFor(mediaItemsForRoom(ctx.store.calendar, room.id));
  return jsonResponse(toRoomMediaResponse(item, cover), 201, ctx.requestId);
}

export async function handleReorderRoomMedia(ctx: RequestContext): Promise<Response> {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, ADMIN_MESSAGE);
  if (adminErr) return adminErr;
  // Same order as the server: path, body, then the room, so a bad request is 400 before 404.
  const roomIdRes = roomIdFor(ctx);
  if (!roomIdRes.ok) return roomIdRes.response;

  const rejected = rejectBody(ctx.init, ctx.requestId);
  if (rejected) return rejected;
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId, { message: 'Request body must be a JSON object.' });
  }

  const errors: FieldError[] = collectUnknownFields(obj, REORDER_KEYS);
  if (!('mediaIds' in obj)) {
    errors.push(fieldError('/mediaIds', 'required', 'mediaIds is required.'));
  } else if (!Array.isArray(obj.mediaIds) || obj.mediaIds.some((id) => typeof id !== 'string')) {
    errors.push(fieldError('/mediaIds', 'invalid_type', 'mediaIds must be an array of strings.'));
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const room = roomById(ctx, auth.caller.orgId, roomIdRes.id);
  if (!room) return errorResponse('not_found', ctx.requestId);
  const current = mediaItemsForRoom(ctx.store.calendar, room.id);
  const ids = obj.mediaIds as string[];
  const known = new Set(current.map((i) => i.id));
  const exact =
    ids.length === current.length && new Set(ids).size === ids.length && ids.every((id) => known.has(id));
  if (!exact) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/mediaIds', 'invalid', 'List each photo or video of the room exactly once.')],
    });
  }

  renumberMedia(ctx.store.calendar, room.id, ids, ctx.store.nowIso());
  ctx.store.audit(auth.caller.orgId, 'calendar.room_media_reordered', 'meeting_room', room.id);
  const reordered = mediaItemsForRoom(ctx.store.calendar, room.id);
  const cover = coverMediaIdFor(reordered);
  return jsonResponse(
    { data: reordered.map((i) => toRoomMediaResponse(i, cover)), nextCursor: null },
    200,
    ctx.requestId
  );
}

export function handleRemoveRoomMedia(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  const adminErr = requireCalendarAdmin(auth.caller, ctx.requestId, ADMIN_MESSAGE);
  if (adminErr) return adminErr;
  const roomRes = roomFor(ctx, auth.caller.orgId);
  if (!roomRes.ok) return roomRes.response;
  const mediaRes = mediaFor(ctx, auth.caller.orgId, roomRes.room.id);
  if (!mediaRes.ok) return mediaRes.response;

  const { calendar } = ctx.store;
  calendar.roomMedia.delete(mediaRes.item.id);
  const remaining = mediaItemsForRoom(calendar, roomRes.room.id);
  renumberMedia(calendar, roomRes.room.id, remaining.map((i) => i.id), ctx.store.nowIso());
  ctx.store.audit(auth.caller.orgId, 'calendar.room_media_removed', 'meeting_room', roomRes.room.id);
  return noContentResponse(ctx.requestId);
}

// Each download, thumbnail or not, writes one blob.download_issued row, like chat attachments
// (issueDemoBlobDownload).
export function handleDownloadRoomMedia(ctx: RequestContext): Response {
  const auth = requireCalendarCaller(ctx);
  if (!auth.ok) return auth.response;
  // absent or original: the photo or video; thumbnail: its small copy when it has one, else the photo.
  const query = parseRawQuery(ctx.rawQuery);
  const variant = query.values.get('variant') ?? 'original';
  if (query.invalidKeys.has('variant') || (variant !== 'original' && variant !== 'thumbnail')) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('variant', 'invalid', 'Use original or thumbnail.')],
    });
  }
  const roomRes = roomFor(ctx, auth.caller.orgId);
  if (!roomRes.ok) return roomRes.response;
  const mediaRes = mediaFor(ctx, auth.caller.orgId, roomRes.room.id);
  if (!mediaRes.ok) return mediaRes.response;

  // Any member who can see the room may read its media; the room check is the authorization.
  const wanted = variant === 'thumbnail' && mediaRes.item.thumbnailBlobId !== null ? mediaRes.item.thumbnailBlobId : mediaRes.item.blobId;
  const blob = ctx.store.chat.blobs.get(wanted);
  if (!blob) return errorResponse('not_found', ctx.requestId);
  return issueDemoBlobDownload(ctx, auth.caller.orgId, blob, auth.caller.userId);
}
