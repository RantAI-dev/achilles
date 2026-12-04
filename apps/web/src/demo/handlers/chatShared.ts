import type { components } from '../../api/schema.gen';
import { activeEligibleMembers, type ConversationRecord, renderConversation } from '../chatStore';
import {
  errorResponse,
  type FieldError,
  fieldError,
  parseUuid,
  type RawQueryMap,
  trimWhitespace,
} from '../http';
import { hasDuplicateTopLevelKey } from '../jsonKeys';
import type { DemoStore } from '../store';

export const NIL_UUID = '00000000-0000-0000-0000-000000000000';
export const MAX_CHAT_BODY_BYTES = 64 * 1024;
export const DEFAULT_CHAT_LIMIT = 50;

const WHOLE_INT_RE = /^[+-]?\d+$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function bodyByteLength(body: RequestInit['body'] | undefined): number {
  if (body === undefined || body === null) return 0;
  if (typeof body === 'string') return utf8Encoder.encode(body).length;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
}

export function checkBodyLimit(
  init: RequestInit,
  maxBytes: number,
  requestId: string
): Response | null {
  if (bodyByteLength(init.body) > maxBytes) {
    return errorResponse('payload_too_large', requestId);
  }
  return null;
}

export async function parseChatJsonBody(
  init: RequestInit,
  requestId: string,
  maxBytes = MAX_CHAT_BODY_BYTES
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const contentType = new Headers(init.headers).get('content-type') ?? '';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!(mime === 'application/json' || (mime.startsWith('application/') && mime.endsWith('+json')))) {
    return { ok: false, response: errorResponse('unsupported_media_type', requestId) };
  }
  const tooLarge = checkBodyLimit(init, maxBytes, requestId);
  if (tooLarge) return { ok: false, response: tooLarge };

  const body = init.body;
  if (body === undefined || body === null) {
    return {
      ok: false,
      response: errorResponse('invalid_request', requestId, {
        message: 'The request body is not valid JSON.',
      }),
    };
  }
  const text = typeof body === 'string' ? body : await new Response(body).text();
  if (text.trim() === '') {
    return {
      ok: false,
      response: errorResponse('invalid_request', requestId, {
        message: 'The request body is not valid JSON.',
      }),
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      hasDuplicateTopLevelKey(text)
    ) {
      return {
        ok: false,
        response: errorResponse('invalid_request', requestId, {
          message: 'The request body is not valid JSON.',
        }),
      };
    }
    return { ok: true, value: parsed };
  } catch {
    return {
      ok: false,
      response: errorResponse('invalid_request', requestId, {
        message: 'The request body is not valid JSON.',
      }),
    };
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function encodeJsonCursor(payload: unknown): string {
  const bytes = utf8Encoder.encode(JSON.stringify(payload));
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeJsonCursor(raw: string): Record<string, unknown> | null {
  if (raw.length === 0 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const padLen = (4 - (raw.length % 4)) % 4;
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const text = utf8Decoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed) || hasDuplicateTopLevelKey(text)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseChatLimit(
  query: RawQueryMap,
  maxLimit: number,
  errors: FieldError[]
): number {
  if (query.invalidKeys.has('limit')) {
    errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
    return DEFAULT_CHAT_LIMIT;
  }
  if (!query.values.has('limit')) {
    return DEFAULT_CHAT_LIMIT;
  }
  const raw = trimWhitespace(query.values.get('limit') ?? '');
  if (!WHOLE_INT_RE.test(raw) || raw.startsWith('-')) {
    errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
    return DEFAULT_CHAT_LIMIT;
  }
  const parsed = Number(raw);
  if (parsed < 1) {
    errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
    return DEFAULT_CHAT_LIMIT;
  }
  return Number.isSafeInteger(parsed) ? Math.min(parsed, maxLimit) : maxLimit;
}

export function isActiveOrgMember(
  store: DemoStore,
  orgId: string,
  userId: string
): components['schemas']['OrgRole'] | null {
  const user = store.users.get(userId);
  const membership = store.findMembership(orgId, userId);
  if (!user || !membership || user.status !== 'active' || membership.deactivatedAt !== null) {
    return null;
  }
  return membership.role;
}

export function resolveActiveOrgMemberIds(
  store: DemoStore,
  callerOrgId: string,
  callerUserId: string,
  rawIds: string[],
  fieldPrefix: string,
  ignoreCaller: boolean,
  errors: FieldError[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (let idx = 0; idx < rawIds.length; idx += 1) {
    const parsed = parseUuid(rawIds[idx]);
    if (!parsed || parsed === NIL_UUID) {
      errors.push(fieldError(`${fieldPrefix}/${idx}`, 'invalid', 'User must be a valid userId.'));
      continue;
    }
    if (ignoreCaller && parsed === callerUserId) continue;
    if (!isActiveOrgMember(store, callerOrgId, parsed)) {
      errors.push(
        fieldError(`${fieldPrefix}/${idx}`, 'invalid', 'User must be an active member of this organization.')
      );
      continue;
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return out;
}

export function findAcceptedExternalPeerOrg(
  store: DemoStore,
  callerOrgId: string,
  callerUserId: string,
  targetUserId: string
): string | null {
  const c1 = store.externalContacts.find(
    (c) =>
      c.orgId === callerOrgId &&
      c.userId === callerUserId &&
      c.contactUserId === targetUserId &&
      c.status === 'accepted' &&
      c.contactOrgId !== null
  );
  if (!c1 || !c1.contactOrgId) return null;

  const c2 = store.externalContacts.find(
    (c) =>
      c.orgId === c1.contactOrgId &&
      c.userId === targetUserId &&
      c.contactOrgId === callerOrgId &&
      c.contactUserId === callerUserId &&
      c.status === 'accepted'
  );
  if (!c2) return null;

  const role1 = isActiveOrgMember(store, callerOrgId, callerUserId);
  const role2 = isActiveOrgMember(store, c1.contactOrgId, targetUserId);
  if (!role1 || role1 === 'guest' || !role2 || role2 === 'guest') {
    return null;
  }
  return c1.contactOrgId;
}

export function isExtDmSendAllowed(
  store: DemoStore,
  conv: ConversationRecord,
  callerOrgId: string,
  callerUserId: string
): boolean {
  const peer = conv.members.find((m) => !(m.orgId === callerOrgId && m.userId === callerUserId));
  if (!peer) return false;
  return findAcceptedExternalPeerOrg(store, callerOrgId, callerUserId, peer.userId) === peer.orgId;
}

export function requireConversationMember(
  store: DemoStore,
  convId: string,
  callerOrgId: string,
  callerUserId: string
): ConversationRecord | null {
  if (convId === NIL_UUID) return null;
  const conv = store.chat.conversations.get(convId);
  if (!conv) return null;
  const member = store.chat.findMember(conv, callerOrgId, callerUserId);
  return member ? conv : null;
}

export function publishConversationCreated(store: DemoStore, conv: ConversationRecord): void {
  const eventId = crypto.randomUUID();
  const occurredAt = store.nowIso();
  for (const member of activeEligibleMembers(store, conv)) {
    const rendered = renderConversation(store, conv, member.orgId, member.userId);
    if (!rendered) continue;
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: 'conversation.created',
      occurredAt,
      tenantId: member.orgId,
      data: { conversation: rendered },
    });
  }
}

export function publishConversationEvent(
  store: DemoStore,
  conv: ConversationRecord,
  eventType: string,
  data: unknown
): void {
  const eventId = crypto.randomUUID();
  const occurredAt = store.nowIso();
  for (const member of activeEligibleMembers(store, conv)) {
    store.eventBus.publishToUser(member.orgId, member.userId, {
      id: eventId,
      type: eventType,
      occurredAt,
      tenantId: member.orgId,
      data,
    });
  }
}
