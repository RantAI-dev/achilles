import type {
  DownloadRecordingResponse,
  MeetingRecordingPageResponse,
  RecordingDisposition,
} from '../../api/clients/meetingRecordings';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  generateToken,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  trimWhitespace,
} from '../http';
import { canReadMeetingSession, syncRunningSession } from '../meetingSessions';
import {
  isRecordingDeletable,
  publishMeetingRecordingChanged,
  publishMeetingRecordingDeleted,
  publishMeetingRecordingReady,
  toMeetingRecordingResponse,
} from '../meetingStatusEvents';
import type { MeetingRecord, MeetingRecordingRecord } from '../meetingsStore';
import type { DemoStore } from '../store';
import { connectionIdError, isConnectionId, storeHostStay } from './meetingRecordingConsent';
import { randomUuid } from '../../lib/randomUuid';
import { type RequestContext, resolveCaller } from './auth';
import { contentDisposition } from './blobs';
import { requireMeetingForParticipant } from './meetings';

/** The bundled playable sample every demo-produced ready recording points at (39,874 bytes, 6 s). */
export const SAMPLE_RECORDING_SIZE_BYTES = 39_874;
export const SAMPLE_RECORDING_DURATION_SECONDS = 6;
export const SAMPLE_RECORDING_FILENAME = 'sample-recording.mp4';
export const SAMPLE_RECORDING_SHA256 = '927f704619bc3e867864745744c986cd67d5257852a60cacb7a3161a7e084cd4';
export const SAMPLE_RECORDING_SOURCE_URL = new URL('../fixtures/sample-recording.mp4', import.meta.url).href;

const MAX_RECORDING_BODY_BYTES = 64 * 1024;
const DOWNLOAD_TTL_MS = 300_000;
export const BLOB_TTL_MS = 365 * 24 * 3_600 * 1_000;
const WHOLE_INT_RE = /^[+-]?\d+$/;

const EMPTY_BODY_KEYS = new Set<string>();
const START_BODY_KEYS = new Set(['connectionId']);

type RecordingBody = { body: Record<string, unknown> } | { response: Response };

/**
 * The `Json` extractor order at this route's 64 KiB cap: content type first (415), then size
 * (413), then JSON shape (400). An absent or empty body is accepted without a content-type check
 * unless the route needs one.
 */
export async function readRecordingBody(
  ctx: RequestContext,
  keys: Set<string>,
  { required = false }: { required?: boolean } = {}
): Promise<RecordingBody> {
  const body = ctx.init.body;
  let byteLength = 0;
  if (typeof body === 'string') byteLength = new TextEncoder().encode(body).length;
  else if (body instanceof ArrayBuffer) byteLength = body.byteLength;
  else if (ArrayBuffer.isView(body)) byteLength = body.byteLength;
  if (byteLength === 0 && !required) return { body: {} };
  const mime = (new Headers(ctx.init.headers).get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!(mime === 'application/json' || (mime.startsWith('application/') && mime.endsWith('+json')))) {
    return { response: errorResponse('unsupported_media_type', ctx.requestId) };
  }
  if (byteLength > MAX_RECORDING_BODY_BYTES) return { response: errorResponse('payload_too_large', ctx.requestId) };
  const parsed = await readJsonObject(body);
  if (!parsed) return { response: errorResponse('invalid_request', ctx.requestId) };
  const unknown = collectUnknownFields(parsed, keys);
  if (unknown.length > 0) return { response: errorResponse('invalid_request', ctx.requestId, { errors: unknown }) };
  return { body: parsed };
}

function invalidIdError(ctx: RequestContext, field: string): Response {
  return errorResponse('invalid_request', ctx.requestId, {
    errors: [fieldError(field, 'invalid_format', 'Must be a valid UUID.')],
  });
}

function durationSecondsBetween(startIso: string, endIso: string): number {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 0;
}

/** Attaches the bundled sample as the ready blob behind `recording`, creating it once. */
export function attachSampleRecordingBlob(store: DemoStore, recording: MeetingRecordingRecord): void {
  if (!recording.blobId || !store.chat.blobs.has(recording.blobId)) {
    const nowMs = Date.now();
    const blobId = recording.blobId ?? randomUuid();
    store.chat.blobs.set(blobId, {
      id: blobId,
      orgId: recording.orgId,
      // Server-owned, like the server's register_server_object: no user holds blob permission tuples.
      ownerUserId: '',
      filename: SAMPLE_RECORDING_FILENAME,
      contentType: 'video/mp4',
      sizeBytes: SAMPLE_RECORDING_SIZE_BYTES,
      sha256: SAMPLE_RECORDING_SHA256,
      status: 'ready',
      createdAt: store.nowIso(),
      uploadedAt: store.nowIso(),
      expiresAt: new Date(nowMs + BLOB_TTL_MS).toISOString(),
      expiresAtMs: nowMs + BLOB_TTL_MS,
      stagedBytes: null,
      finalBytes: null,
      detectedType: 'video/mp4',
      sourceUrl: SAMPLE_RECORDING_SOURCE_URL,
    });
    recording.blobId = blobId;
  }
  recording.sizeBytes = SAMPLE_RECORDING_SIZE_BYTES;
  recording.contentType = 'video/mp4';
}

/** The one seeded ready recording: session 1 of the first fixture meeting, for its whole roster. */
export function seedSampleRecording(store: DemoStore, meeting: MeetingRecord): MeetingRecordingRecord {
  const now = store.nowIso();
  const seededMs = Date.parse(now);
  for (const p of meeting.participants) p.sessions.set(1, seededMs);
  const recording: MeetingRecordingRecord = {
    id: randomUuid(),
    orgId: meeting.orgId ?? meeting.hostOrgId,
    meetingId: meeting.id,
    sessionNumber: 1,
    status: 'ready',
    startedBy: meeting.hostId,
    startedAt: now,
    endedAt: now,
    endReason: 'host_stopped',
    durationSeconds: SAMPLE_RECORDING_DURATION_SECONDS,
    sizeBytes: SAMPLE_RECORDING_SIZE_BYTES,
    contentType: 'video/mp4',
    blobId: null,
    createdAt: now,
    createdOrder: store.meetings.nextOrder(),
    updatedAt: now,
  };
  attachSampleRecordingBlob(store, recording);
  return recording;
}

/**
 * Moves a `stopping` or `processing` recording to `ready` with the sample file attached.
 * The synchronous path tests use instead of waiting out the browser progression timers.
 */
export function finalizeRecordingToReady(store: DemoStore, recordingId: string): MeetingRecordingRecord | undefined {
  const recording = store.meetings.findRecordingById(recordingId);
  if (!recording) return undefined;
  if (recording.status !== 'processing' && recording.status !== 'stopping') return recording;
  const meeting = store.meetings.meetings.get(recording.meetingId);
  attachSampleRecordingBlob(store, recording);
  recording.endedAt ??= store.nowIso();
  recording.durationSeconds ??= durationSecondsBetween(recording.startedAt, recording.endedAt);
  recording.status = 'ready';
  recording.updatedAt = store.nowIso();
  if (meeting) {
    publishMeetingRecordingChanged(store, meeting, recording);
    publishMeetingRecordingReady(store, meeting, recording);
  }
  store.meetings.emitRecordingChange(recording.meetingId);
  return recording;
}

function scheduleBrowserStart(store: DemoStore, recording: MeetingRecordingRecord): void {
  store.meetings.scheduleRecordingTimer(600, () => {
    const current = store.meetings.findRecording(recording.meetingId, recording.id);
    const meeting = store.meetings.meetings.get(recording.meetingId);
    if (!current || current.status !== 'starting' || !meeting) return;
    current.status = 'recording';
    current.updatedAt = store.nowIso();
    publishMeetingRecordingChanged(store, meeting, current);
    store.meetings.emitRecordingChange(current.meetingId);
  });
}

function scheduleBrowserStop(store: DemoStore, recording: MeetingRecordingRecord): void {
  store.meetings.scheduleRecordingTimer(400, () => {
    const current = store.meetings.findRecording(recording.meetingId, recording.id);
    const meeting = store.meetings.meetings.get(recording.meetingId);
    if (!current || current.status !== 'stopping' || !meeting) return;
    current.status = 'processing';
    current.endedAt = store.nowIso();
    current.durationSeconds = durationSecondsBetween(current.startedAt, current.endedAt);
    current.sizeBytes = SAMPLE_RECORDING_SIZE_BYTES;
    current.updatedAt = store.nowIso();
    publishMeetingRecordingChanged(store, meeting, current);
    store.meetings.emitRecordingChange(current.meetingId);
  });
  store.meetings.scheduleRecordingTimer(1_200, () => finalizeRecordingToReady(store, recording.id));
}

interface RecordingCursor {
  v: 1;
  createdAt: string;
  order: number;
  id: string;
}

function encodeRecordingCursor(cursor: RecordingCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeRecordingCursor(raw: string): RecordingCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  const padLen = (4 - (raw.length % 4)) % 4;
  if (padLen === 3) return null;
  try {
    const binary = atob(raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<RecordingCursor>;
    if (
      parsed.v !== 1 ||
      typeof parsed.createdAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.createdAt)) ||
      typeof parsed.order !== 'number' ||
      !Number.isInteger(parsed.order) ||
      typeof parsed.id !== 'string' ||
      !parseUuid(parsed.id)
    ) {
      return null;
    }
    return { v: 1, createdAt: parsed.createdAt, order: parsed.order, id: parsed.id };
  } catch {
    return null;
  }
}

function compareRecordingsNewestFirst(a: MeetingRecordingRecord, b: MeetingRecordingRecord): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  if (a.createdOrder !== b.createdOrder) return b.createdOrder - a.createdOrder;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function isAfterCursor(recording: MeetingRecordingRecord, cursor: RecordingCursor): boolean {
  if (recording.createdAt !== cursor.createdAt) return recording.createdAt < cursor.createdAt;
  if (recording.createdOrder !== cursor.order) return recording.createdOrder < cursor.order;
  return recording.id < cursor.id;
}

export async function handleStartRecording(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readRecordingBody(ctx, START_BODY_KEYS);
  if ('response' in read) return read.response;
  const connectionId = read.body.connectionId ?? null;
  if (connectionId !== null && typeof connectionId !== 'string') return errorResponse('invalid_request', ctx.requestId);
  if (!parseUuid(ctx.params.id ?? '')) return invalidIdError(ctx, 'id');
  if (connectionId !== null && !isConnectionId(connectionId)) {
    return errorResponse('invalid_request', ctx.requestId, { errors: [connectionIdError()] });
  }
  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  if (participant.role !== 'host') return errorResponse('permission_denied', ctx.requestId);
  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);
  if (meeting.status !== 'live') {
    return errorResponse('meeting_not_live', ctx.requestId, {
      message: 'This meeting is not running. Join it to start recording.',
    });
  }
  syncRunningSession(meeting);
  if (ctx.store.meetings.activeRecordingRecord(meeting.id)) {
    return errorResponse('recording_already_active', ctx.requestId);
  }
  if (ctx.store.meetings.anyActiveRecording()) {
    return errorResponse('recording_busy', ctx.requestId, { retryAfter: 60 });
  }
  const orgId = meeting.orgId ?? auth.caller.orgId;
  if (ctx.store.meetings.orgUsedRecordingBytes(orgId) >= ctx.store.meetings.orgRecordingQuotaBytes) {
    return errorResponse('recording_storage_limit_reached', ctx.requestId);
  }
  const now = ctx.store.meetings.nowIso();
  const recording: MeetingRecordingRecord = {
    id: randomUuid(),
    orgId,
    meetingId: meeting.id,
    sessionNumber: meeting.sessionNumber,
    // Browser sessions watch the brief `starting` phase; the contract door is already connected
    // to LiveKit by webhook, so its egress is recording from the first answer.
    status: ctx.browserSession.enabled ? 'starting' : 'recording',
    startedBy: auth.caller.userId,
    startedAt: now,
    endedAt: null,
    endReason: null,
    durationSeconds: null,
    sizeBytes: null,
    contentType: 'video/mp4',
    blobId: null,
    createdAt: now,
    createdOrder: ctx.store.meetings.nextOrder(),
    updatedAt: now,
    browserOrigin: ctx.browserSession.enabled,
  };
  ctx.store.meetings.addRecording(recording);
  if (connectionId !== null) storeHostStay(recording, auth.caller.userId, connectionId);
  ctx.store.audit(orgId, 'meeting.recording_started', 'meeting_recording', recording.id);
  publishMeetingRecordingChanged(ctx.store, meeting, recording);
  ctx.store.meetings.emitRecordingChange(meeting.id);
  if (ctx.browserSession.enabled) scheduleBrowserStart(ctx.store, recording);
  return jsonResponse(toMeetingRecordingResponse(recording), 201, ctx.requestId);
}

export async function handleStopRecording(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readRecordingBody(ctx, EMPTY_BODY_KEYS);
  if ('response' in read) return read.response;
  const idErrors: FieldError[] = [];
  if (!parseUuid(ctx.params.id ?? '')) idErrors.push(fieldError('id', 'invalid_format', 'Must be a valid UUID.'));
  if (!parseUuid(ctx.params.recordingId ?? '')) {
    idErrors.push(fieldError('recordingId', 'invalid_format', 'Must be a valid UUID.'));
  }
  if (idErrors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors: idErrors });
  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  // Server parity (service.rs stop): on a call the host check precedes the conflict and no
  // recording lookup happens; on a non-call meeting the recording lookup (404) precedes host.
  const recordingId = parseUuid(ctx.params.recordingId ?? '')!;
  if (meeting.kind === 'call') {
    if (participant.role !== 'host') return errorResponse('permission_denied', ctx.requestId);
    return errorResponse('conflict', ctx.requestId);
  }
  const recording = ctx.store.meetings.findRecording(meeting.id, recordingId);
  if (!recording) return errorResponse('not_found', ctx.requestId);
  if (participant.role !== 'host') return errorResponse('permission_denied', ctx.requestId);
  if (recording.status === 'processing' || recording.status === 'ready' || recording.status === 'failed') {
    return errorResponse('recording_not_active', ctx.requestId);
  }
  if (recording.status === 'stopping') {
    return jsonResponse(toMeetingRecordingResponse(recording), 200, ctx.requestId);
  }
  recording.status = 'stopping';
  recording.endReason = 'host_stopped';
  recording.updatedAt = ctx.store.meetings.nowIso();
  ctx.store.audit(meeting.orgId ?? auth.caller.orgId, 'meeting.recording_stopped', 'meeting_recording', recording.id);
  publishMeetingRecordingChanged(ctx.store, meeting, recording);
  ctx.store.meetings.emitRecordingChange(meeting.id);
  if (ctx.browserSession.enabled) scheduleBrowserStop(ctx.store, recording);
  return jsonResponse(toMeetingRecordingResponse(recording), 200, ctx.requestId);
}

export function handleListRecordings(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const errors: FieldError[] = [];
  if (!parseUuid(ctx.params.id ?? '')) {
    errors.push(fieldError('id', 'invalid_format', 'Must be a valid UUID.'));
  }
  const query = parseRawQuery(ctx.rawQuery);
  let limit = 50;
  const rawLimit = query.values.get('limit');
  if (query.invalidKeys.has('limit')) {
    errors.push(fieldError('limit', 'invalid', 'Use a valid query value.'));
  } else if (rawLimit !== undefined) {
    const trimmed = trimWhitespace(rawLimit);
    const parsedLimit = WHOLE_INT_RE.test(trimmed) ? Number(trimmed) : NaN;
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
      errors.push(fieldError('limit', 'out_of_range', 'Limit must be at least 1.'));
    } else {
      limit = Math.min(parsedLimit, 100);
    }
  }
  let cursor: RecordingCursor | null = null;
  const rawCursor = query.values.get('cursor');
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Cursor is malformed or expired.'));
  } else if (rawCursor !== undefined) {
    cursor = decodeRecordingCursor(rawCursor);
    if (!cursor) errors.push(fieldError('cursor', 'invalid', 'Cursor is malformed or expired.'));
  }
  if (errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });
  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  const readable = ctx.store.meetings
    .recordingsForMeeting(meeting.id)
    .filter((r) => canReadMeetingSession(ctx.store, meeting, participant, r.sessionNumber))
    .sort(compareRecordingsNewestFirst);
  const afterCursor = cursor ? readable.filter((r) => isAfterCursor(r, cursor)) : readable;
  const slice = afterCursor.slice(0, limit);
  const last = slice[slice.length - 1];
  const nextCursor =
    afterCursor.length > limit && last
      ? encodeRecordingCursor({ v: 1, createdAt: last.createdAt, order: last.createdOrder, id: last.id })
      : null;
  const body: MeetingRecordingPageResponse = {
    data: slice.map((r) => toMeetingRecordingResponse(r)),
    nextCursor,
  };
  return jsonResponse(body, 200, ctx.requestId);
}

export function handleDownloadRecording(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const errors: FieldError[] = [];
  const meetingId = parseUuid(ctx.params.id ?? '');
  if (!meetingId) errors.push(fieldError('id', 'invalid_format', 'Must be a valid UUID.'));
  const recordingId = parseUuid(ctx.params.recordingId ?? '');
  if (!recordingId) errors.push(fieldError('recordingId', 'invalid_format', 'Must be a valid UUID.'));
  const query = parseRawQuery(ctx.rawQuery);
  const rawDisposition = query.values.get('disposition');
  let disposition: RecordingDisposition = 'inline';
  if (query.invalidKeys.has('disposition')) {
    errors.push(fieldError('disposition', 'invalid', 'Use a valid query value.'));
  } else if (rawDisposition !== undefined) {
    if (rawDisposition === 'inline' || rawDisposition === 'attachment') {
      disposition = rawDisposition;
    } else {
      errors.push(fieldError('disposition', 'invalid', 'Disposition must be inline or attachment.'));
    }
  }
  if (errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });
  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  const recording = ctx.store.meetings.findRecording(meeting.id, recordingId!);
  if (!recording || !canReadMeetingSession(ctx.store, meeting, participant, recording.sessionNumber)) {
    return errorResponse('not_found', ctx.requestId);
  }
  const blob = recording.blobId ? ctx.store.chat.blobs.get(recording.blobId) : undefined;
  if (recording.status !== 'ready' || !blob) return errorResponse('conflict', ctx.requestId);
  const nowMs = Date.now();
  const token = generateToken();
  ctx.store.chat.downloadTokens.set(token, {
    token,
    blobId: blob.id,
    expiresAtMs: nowMs + DOWNLOAD_TTL_MS,
    disposition,
  });
  ctx.store.audit(meeting.orgId ?? auth.caller.orgId, 'blob.download_issued', 'blob', blob.id);
  const body: DownloadRecordingResponse = {
    recording: toMeetingRecordingResponse(recording),
    download: {
      method: 'GET',
      url: `https://blobs.demo.invalid/demo-downloads/${blob.id}?token=${token}&response-content-disposition=${encodeURIComponent(contentDisposition(blob.filename, disposition))}`,
      expiresAt: new Date(nowMs + DOWNLOAD_TTL_MS).toISOString(),
    },
  };
  return jsonResponse(body, 200, ctx.requestId, { 'Cache-Control': 'no-store' });
}

export function handleDeleteRecording(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const idErrors: FieldError[] = [];
  if (!parseUuid(ctx.params.id ?? '')) idErrors.push(fieldError('id', 'invalid_format', 'Must be a valid UUID.'));
  if (!parseUuid(ctx.params.recordingId ?? '')) {
    idErrors.push(fieldError('recordingId', 'invalid_format', 'Must be a valid UUID.'));
  }
  if (idErrors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors: idErrors });
  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  // Server parity (library.rs delete): same order as stop — call host/conflict first, else 404 then host.
  const recordingId = parseUuid(ctx.params.recordingId ?? '')!;
  if (meeting.kind === 'call') {
    if (participant.role !== 'host') return errorResponse('permission_denied', ctx.requestId);
    return errorResponse('conflict', ctx.requestId);
  }
  const recording = ctx.store.meetings.findRecording(meeting.id, recordingId);
  if (!recording) return errorResponse('not_found', ctx.requestId);
  if (participant.role !== 'host') return errorResponse('permission_denied', ctx.requestId);
  if (!isRecordingDeletable(recording.status)) return errorResponse('conflict', ctx.requestId);
  ctx.store.meetings.removeRecording(meeting.id, recordingId);
  publishMeetingRecordingDeleted(ctx.store, meeting, recording);
  if (recording.blobId) {
    ctx.store.chat.blobs.delete(recording.blobId);
    for (const [token, tokenRec] of ctx.store.chat.downloadTokens) {
      if (tokenRec.blobId === recording.blobId) ctx.store.chat.downloadTokens.delete(token);
    }
  }
  ctx.store.audit(meeting.orgId ?? auth.caller.orgId, 'meeting.recording_deleted', 'meeting_recording', recording.id);
  return noContentResponse(ctx.requestId);
}
