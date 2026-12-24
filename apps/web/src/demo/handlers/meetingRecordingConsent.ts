// The demo's answers to the recording notice, in the guard order of the server
// (crates/achilles-server/src/meetings/recording_consent.rs). The demo recorder, like today's server
// recorder, cannot apply a withdrawal, so it stores none.
import type { RecordingConsentDecision, RecordingConsentResponse } from '../../api/clients/meetingRecordings';
import { errorResponse, type FieldError, fieldError, jsonResponse, parseUuid } from '../http';
import type { MeetingRecordingRecord } from '../meetingsStore';
import { type RequestContext, resolveCaller } from './auth';
import { readRecordingBody } from './meetingRecordings';
import { requireMeetingForParticipant } from './meetings';

const CONNECTION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_REVISIONS_PER_CONNECTION = 20;
const MAX_CONNECTIONS_PER_PERSON = 50;
const MAX_REVISION = 2_147_483_647;
// A stay ends here, as on the server, so a higher revision is always left for a withdrawal.
const MAX_STAY_REVISION = 1_000_000;
const BODY_KEYS = new Set(['connectionId', 'decision', 'revision']);

interface StoredConsent extends RecordingConsentResponse {
  userId: string;
}

// Keyed by the record the demo store holds, so a deleted or reset recording takes its rows with it.
const consents = new WeakMap<MeetingRecordingRecord, StoredConsent[]>();

export function storedRecordingConsents(recording: MeetingRecordingRecord): readonly StoredConsent[] {
  return consents.get(recording) ?? [];
}

export function isConnectionId(raw: string): boolean {
  return CONNECTION_ID_RE.test(raw);
}

export function connectionIdError(): FieldError {
  return fieldError('/connectionId', 'invalid_format', 'Use 1 to 128 letters, digits, underscores or hyphens.');
}

function append(
  recording: MeetingRecordingRecord,
  userId: string,
  row: { connectionId: string; decision: RecordingConsentDecision; revision: number },
  decidedAt: string
): StoredConsent {
  const stored = { userId, ...row, decidedAt };
  consents.set(recording, [...storedRecordingConsents(recording), stored]);
  return stored;
}

/** The host's own answer at the start is the first one of that connection. */
export function storeHostStay(recording: MeetingRecordingRecord, userId: string, connectionId: string): void {
  append(recording, userId, { connectionId, decision: 'stay', revision: 1 }, recording.createdAt);
}

function answer(ctx: RequestContext, stored: StoredConsent): Response {
  const { connectionId, decision, revision, decidedAt } = stored;
  const body: RecordingConsentResponse = { connectionId, decision, revision, decidedAt };
  return jsonResponse(body, 200, ctx.requestId);
}

export async function handlePutRecordingConsent(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const read = await readRecordingBody(ctx, BODY_KEYS, { required: true });
  if ('response' in read) return read.response;
  const { connectionId, decision, revision } = read.body;
  if (
    typeof connectionId !== 'string' ||
    (decision !== 'stay' && decision !== 'withdraw') ||
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    Math.abs(revision) > MAX_REVISION
  ) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const meetingId = parseUuid(ctx.params.id ?? '');
  const recordingId = parseUuid(ctx.params.recordingId ?? '');
  const errors: FieldError[] = [];
  if (!meetingId) errors.push(fieldError('id', 'invalid_format', 'Must be a valid UUID.'));
  else if (!recordingId) errors.push(fieldError('recordingId', 'invalid_format', 'Must be a valid UUID.'));
  else {
    if (!isConnectionId(connectionId)) errors.push(connectionIdError());
    if (revision < 1) errors.push(fieldError('/revision', 'out_of_range', 'Must be 1 or more.'));
    if (decision === 'stay' && revision > MAX_STAY_REVISION) {
      errors.push(fieldError('/revision', 'out_of_range', `Must be ${MAX_STAY_REVISION} or less for a stay.`));
    }
  }
  if (errors.length > 0) return errorResponse('invalid_request', ctx.requestId, { errors });

  const found = requireMeetingForParticipant(ctx, auth.caller, ctx.params.id);
  if (!found.ok) return found.response;
  const { meeting, participant } = found;
  if (meeting.kind === 'call') return errorResponse('conflict', ctx.requestId);
  const isAdmitted = participant.role === 'host' || participant.admissionState === 'admitted';
  if (meeting.orgId !== auth.caller.orgId || !isAdmitted) return errorResponse('not_found', ctx.requestId);
  const recording = ctx.store.meetings.findRecording(meeting.id, recordingId!);
  if (!recording) return errorResponse('not_found', ctx.requestId);
  if (decision === 'withdraw') return errorResponse('recording_withdrawal_not_supported', ctx.requestId);

  const own = storedRecordingConsents(recording).filter((c) => c.userId === auth.caller.userId);
  const ofConnection = own.filter((c) => c.connectionId === connectionId);
  const newest = ofConnection.reduce<StoredConsent | null>(
    (best, c) => (best && best.revision >= c.revision ? best : c),
    null
  );
  if (newest && newest.revision >= revision) return answer(ctx, newest);
  if (recording.status !== 'starting' && recording.status !== 'recording') {
    return errorResponse('recording_not_active', ctx.requestId);
  }
  if (ofConnection.length >= MAX_REVISIONS_PER_CONNECTION) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This connection has answered too often for this recording.',
    });
  }
  const others = new Set(own.map((c) => c.connectionId).filter((id) => id !== connectionId));
  if (others.size >= MAX_CONNECTIONS_PER_PERSON) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'You have answered from too many connections for this recording.',
    });
  }
  return answer(
    ctx,
    append(recording, auth.caller.userId, { connectionId, decision, revision }, ctx.store.meetings.nowIso())
  );
}
