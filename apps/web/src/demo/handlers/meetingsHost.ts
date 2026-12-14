import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parseUuid,
  readJsonObject,
} from '../http';
import { syncRunningSession } from '../meetingSessions';
import {
  publishMeetingRosterChangedToAll,
  publishMeetingSettingsChanged,
  publishMeetingStatusChanged,
} from '../meetingStatusEvents';
import type { MeetingParticipantRecord, MeetingRecord } from '../meetingsStore';
import { type RequestContext, resolveCaller } from './auth';
import {
  parseEmptyOrUnitBody,
  requireHostParticipant,
  toMeetingDetailResponse,
} from './meetings';

/** The server parses both path ids before any permission check, so a malformed id is a 400 for everyone. */
function parseTargetPath(
  ctx: RequestContext
): { ok: true; userId: string } | { ok: false; response: Response } {
  const invalid = (param: string) => ({
    ok: false as const,
    response: errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError(param, 'invalid_format', 'Use a valid UUID.')],
    }),
  });
  if (!parseUuid(ctx.params.id)) return invalid('id');
  const userId = parseUuid(ctx.params.userId);
  if (!userId) return invalid('userId');
  return { ok: true, userId };
}

function requireTargetParticipant(
  ctx: RequestContext,
  meeting: MeetingRecord,
  userId: string
): { ok: true; target: MeetingParticipantRecord } | { ok: false; response: Response } {
  const target = ctx.store.meetings.findParticipant(meeting, userId);
  if (!target) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }
  return { ok: true, target };
}

export async function handleUpdateMeetingSettings(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const body = await readJsonObject(ctx.init.body);
  if (!body) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    return errorResponse('invalid_request', ctx.requestId, {
      message: 'At least one setting must be provided.',
    });
  }

  const errors: FieldError[] = [];
  let nextLockedInput: boolean | undefined;
  let nextLobbyInput: boolean | undefined;
  let nextChatInput: boolean | undefined;

  for (const key of keys) {
    const val = body[key];
    if (key === 'isLocked') {
      if (typeof val === 'boolean') {
        nextLockedInput = val;
      } else {
        errors.push(
          fieldError(
            '/isLocked',
            val === null ? 'null_not_allowed' : 'invalid_type',
            'isLocked must be a boolean.'
          )
        );
      }
    } else if (key === 'isLobbyEnabled') {
      if (typeof val === 'boolean') {
        nextLobbyInput = val;
      } else {
        errors.push(
          fieldError(
            '/isLobbyEnabled',
            val === null ? 'null_not_allowed' : 'invalid_type',
            'isLobbyEnabled must be a boolean.'
          )
        );
      }
    } else if (key === 'isChatEnabled') {
      if (typeof val === 'boolean') {
        nextChatInput = val;
      } else {
        errors.push(
          fieldError(
            '/isChatEnabled',
            val === null ? 'null_not_allowed' : 'invalid_type',
            'isChatEnabled must be a boolean.'
          )
        );
      }
    } else {
      errors.push(fieldError(`/${key}`, 'unknown_field', 'Unknown field.'));
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') {
    return errorResponse('conflict', ctx.requestId);
  }
  if (meeting.status === 'ended') {
    return errorResponse('meeting_ended', ctx.requestId);
  }

  const curLocked = meeting.isLocked;
  const curLobby = meeting.isLobbyEnabled;
  const curChat = meeting.isChatEnabled;
  const nextLocked = nextLockedInput ?? curLocked;
  const nextLobby = nextLobbyInput ?? curLobby;
  const nextChat = nextChatInput ?? curChat;
  const nowIso = ctx.store.meetings.nowIso();

  let admissionChanged = false;
  if (!curLobby && nextLobby) {
    for (const p of meeting.participants) {
      if (p.role !== 'host' && p.admissionState === 'admitted' && p.connectedAtMs === null) {
        p.admissionState = 'pending';
        admissionChanged = true;
      }
    }
  } else if (curLobby && !nextLobby) {
    for (const p of meeting.participants) {
      if (p.role !== 'host' && (p.admissionState === 'pending' || p.admissionState === 'waiting')) {
        p.admissionState = 'admitted';
        admissionChanged = true;
      }
    }
  }

  if (nextLocked !== curLocked || nextLobby !== curLobby || nextChat !== curChat) {
    meeting.isLocked = nextLocked;
    meeting.isLobbyEnabled = nextLobby;
    meeting.isChatEnabled = nextChat;
    meeting.updatedAt = nowIso;
  }
  syncRunningSession(meeting);
  if (nextChat !== curChat) {
    ctx.store.audit(auth.caller.orgId, 'meeting.chat_setting_changed', 'meeting', meeting.id, { isChatEnabled: nextChat });
    publishMeetingSettingsChanged(ctx.store, meeting);
  }
  // Turning the lobby off admits waiting guests; an open simulated stage must show them.
  if (curLobby && !nextLobby) ctx.store.meetings.emitRosterChange(meeting.id);
  if (admissionChanged) publishMeetingRosterChangedToAll(ctx.store, meeting);

  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, auth.caller.userId), 200, ctx.requestId);
}

export async function handleAdmitParticipant(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;
  const targetPath = parseTargetPath(ctx);
  if (!targetPath.ok) return targetPath.response;

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);

  const targetRes = requireTargetParticipant(ctx, meeting, targetPath.userId);
  if (!targetRes.ok) return targetRes.response;
  const { target } = targetRes;

  if (target.role === 'host') {
    return errorResponse('conflict', ctx.requestId, { message: 'Cannot admit the meeting host.' });
  }
  if (target.admissionState !== 'admitted') {
    target.admissionState = 'admitted';
    meeting.updatedAt = ctx.store.meetings.nowIso();
    syncRunningSession(meeting);
    // The simulated stage follows admissions, so someone admitted (again) appears on it.
    ctx.store.meetings.emitRosterChange(meeting.id);
    publishMeetingRosterChangedToAll(ctx.store, meeting);
  }

  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, auth.caller.userId), 200, ctx.requestId);
}

export async function handleDenyParticipant(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;
  const targetPath = parseTargetPath(ctx);
  if (!targetPath.ok) return targetPath.response;

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);

  const targetRes = requireTargetParticipant(ctx, meeting, targetPath.userId);
  if (!targetRes.ok) return targetRes.response;
  const { target } = targetRes;

  if (target.role === 'host') {
    return errorResponse('conflict', ctx.requestId, { message: 'Cannot deny the meeting host.' });
  }
  if (target.admissionState === 'admitted') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Cannot deny an admitted participant; use kick instead.',
    });
  }
  if (target.admissionState !== 'rejected') {
    target.admissionState = 'rejected';
    meeting.updatedAt = ctx.store.meetings.nowIso();
    syncRunningSession(meeting);
    publishMeetingRosterChangedToAll(ctx.store, meeting);
  }

  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, auth.caller.userId), 200, ctx.requestId);
}

export async function handleKickParticipant(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;
  const targetPath = parseTargetPath(ctx);
  if (!targetPath.ok) return targetPath.response;

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);

  const targetRes = requireTargetParticipant(ctx, meeting, targetPath.userId);
  if (!targetRes.ok) return targetRes.response;
  const { target } = targetRes;

  if (target.role === 'host') {
    return errorResponse('conflict', ctx.requestId, { message: 'Cannot kick the meeting host.' });
  }

  const wasConnected = target.connectedAtMs !== null;
  const nowMs = ctx.store.meetings.nowMs();
  target.admissionState = 'rejected';
  target.livekitSid = null;
  target.connectedAtMs = null;
  meeting.updatedAt = new Date(nowMs).toISOString();

  if (meeting.status === 'live' && wasConnected && !ctx.store.meetings.anyConnected(meeting)) {
    meeting.emptySinceMs = nowMs;
    meeting.reapEpoch += 1;
  }

  syncRunningSession(meeting);
  ctx.store.meetings.emitHostAction(meeting.id, { kind: 'kick', userId: target.userId });
  ctx.store.meetings.emitRosterChange(meeting.id);
  publishMeetingRosterChangedToAll(ctx.store, meeting);
  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, auth.caller.userId), 200, ctx.requestId);
}

export async function handleMuteParticipant(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;
  const targetPath = parseTargetPath(ctx);
  if (!targetPath.ok) return targetPath.response;

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);

  const targetRes = requireTargetParticipant(ctx, meeting, targetPath.userId);
  if (!targetRes.ok) return targetRes.response;

  if (meeting.status !== 'live') {
    return errorResponse('conflict', ctx.requestId, { message: 'Meeting is not live.' });
  }
  ctx.store.meetings.emitHostAction(meeting.id, { kind: 'mute', userId: targetRes.target.userId });
  return noContentResponse(ctx.requestId);
}

export async function handleMuteAll(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  if (meeting.status === 'ended') return errorResponse('meeting_ended', ctx.requestId);
  if (meeting.status !== 'live') {
    return errorResponse('conflict', ctx.requestId, { message: 'Meeting is not live.' });
  }
  ctx.store.meetings.emitHostAction(meeting.id, { kind: 'mute_all', hostId: meeting.hostId });
  return noContentResponse(ctx.requestId);
}

export async function handleEndMeeting(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const bodyCheck = await parseEmptyOrUnitBody(ctx.init, ctx.requestId);
  if (!bodyCheck.ok) return bodyCheck.response;

  const found = requireHostParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting } = found;

  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);

  const nowMs = ctx.store.meetings.nowMs();
  if (meeting.status === 'live') {
    ctx.store.meetings.closeMeeting(meeting, 'host_ended', nowMs);
    ctx.store.meetings.emitHostAction(meeting.id, { kind: 'end' });
  } else if (meeting.status === 'idle' && meeting.kind !== 'scheduled') {
    const nowIso = new Date(nowMs).toISOString();
    meeting.status = 'ended';
    meeting.endedAt = nowIso;
    meeting.endReason = 'host_ended';
    meeting.updatedAt = nowIso;
    syncRunningSession(meeting);
    publishMeetingStatusChanged(ctx.store, meeting);
    ctx.store.meetings.emitHostAction(meeting.id, { kind: 'end' });
  }

  return jsonResponse(toMeetingDetailResponse(meeting, ctx.store, auth.caller.userId), 200, ctx.requestId);
}
