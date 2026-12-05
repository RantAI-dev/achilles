import { isPlainObject, parseChatJsonBody } from './chatShared';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  parseRawQuery,
  parseUuid,
  trimWhitespace,
} from '../http';
import { parseRfc3339, toWireNotification } from '../notificationsStore';
import {
  parseNotificationCursor,
  type NotificationCursor,
  selectNotificationPage,
} from '../notificationsCursor';
import { type RequestContext, resolveCaller } from './auth';

const DEFAULT_NOTIFY_LIMIT = 30;
const MAX_NOTIFY_LIMIT = 100;
const WHOLE_INT_RE = /^[+-]?\d+$/;
const READ_ALL_KEYS = new Set(['upToOccurredAt']);
const SETTINGS_KEYS = new Set(['isDndEnabled', 'dndEndsAt']);

export function handleListNotifications(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { caller } = auth;

  const query = parseRawQuery(ctx.rawQuery);
  const errors: FieldError[] = [];

  let limit = DEFAULT_NOTIFY_LIMIT;
  if (query.invalidKeys.has('limit')) {
    errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
  } else if (query.values.has('limit')) {
    const raw = trimWhitespace(query.values.get('limit') ?? '');
    if (!WHOLE_INT_RE.test(raw) || raw.startsWith('-')) {
      errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
    } else {
      const parsed = Number(raw);
      if (parsed < 1) {
        errors.push(fieldError('limit', 'invalid', 'Use a whole number of at least 1.'));
      } else {
        limit = Number.isSafeInteger(parsed)
          ? Math.min(parsed, MAX_NOTIFY_LIMIT)
          : MAX_NOTIFY_LIMIT;
      }
    }
  }

  let unreadOnly = false;
  if (query.invalidKeys.has('unreadOnly')) {
    errors.push(fieldError('unreadOnly', 'invalid', 'Use true or false.'));
  } else if (query.values.has('unreadOnly')) {
    const raw = query.values.get('unreadOnly');
    if (raw === 'true') {
      unreadOnly = true;
    } else if (raw === 'false') {
      unreadOnly = false;
    } else {
      errors.push(fieldError('unreadOnly', 'invalid', 'Use true or false.'));
    }
  }

  let cursor: NotificationCursor | null = null;
  if (query.invalidKeys.has('cursor')) {
    errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
  } else if (query.values.has('cursor')) {
    cursor = parseNotificationCursor(query.values.get('cursor') ?? '');
    if (!cursor) {
      errors.push(fieldError('cursor', 'invalid', 'Use the nextCursor of a previous page.'));
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const filtered = ctx.store.notifications.rows.filter((r) => {
    if (r.orgId !== caller.orgId || r.recipientId !== caller.userId) return false;
    if (unreadOnly && r.isRead) return false;
    return true;
  });

  const page = selectNotificationPage(
    filtered,
    cursor,
    limit,
    ctx.store.notifications.bumpCounter
  );
  if (!page.ok) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('cursor', 'invalid', 'Start again from the first page.')],
    });
  }
  const { nextCursor } = page;

  const data = page.rows.map((row) =>
    toWireNotification(ctx.store, row, caller.orgId, caller.userId)
  );
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export function handleUnreadCount(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const unreadCount = ctx.store.notifications.unreadCount(
    ctx.store,
    auth.caller.orgId,
    auth.caller.userId
  );
  return jsonResponse({ unreadCount }, 200, ctx.requestId);
}

export function handleMarkOneRead(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('id', 'invalid_format', 'Use a valid UUID.')],
    });
  }

  const outcome = ctx.store.notifications.markOneRead(
    ctx.store,
    auth.caller.orgId,
    auth.caller.userId,
    id
  );
  if (outcome === 'not_found') {
    return errorResponse('not_found', ctx.requestId);
  }
  return noContentResponse(ctx.requestId);
}

export async function handleMarkAllNotificationsRead(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/upToOccurredAt', 'invalid', 'Request body must be a JSON object.')],
    });
  }

  const errors = collectUnknownFields(parsed.value, READ_ALL_KEYS);
  const hasField = 'upToOccurredAt' in parsed.value;
  const rawVal = parsed.value.upToOccurredAt;
  let parsedInstant: ReturnType<typeof parseRfc3339> = null;

  if (!hasField) {
    errors.push(
      fieldError('/upToOccurredAt', 'required', 'Provide upToOccurredAt as an RFC 3339 instant or null.')
    );
  } else if (rawVal !== null && typeof rawVal !== 'string') {
    errors.push(
      fieldError('/upToOccurredAt', 'invalid', 'Provide upToOccurredAt as an RFC 3339 instant or null.')
    );
  } else if (typeof rawVal === 'string') {
    parsedInstant = parseRfc3339(rawVal);
    if (!parsedInstant) {
      errors.push(fieldError('/upToOccurredAt', 'invalid', 'Use a valid RFC 3339 instant or null.'));
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const unreadCount = ctx.store.notifications.markAllRead(
    ctx.store,
    auth.caller.orgId,
    auth.caller.userId,
    parsedInstant
  );
  return jsonResponse({ unreadCount }, 200, ctx.requestId);
}

export function handleGetNotificationSettings(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const settings = ctx.store.notifications.getSettings(auth.caller.orgId, auth.caller.userId);
  return jsonResponse(settings, 200, ctx.requestId);
}

export async function handlePutNotificationSettings(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const parsed = await parseChatJsonBody(ctx.init, ctx.requestId);
  if (!parsed.ok) return parsed.response;
  if (!isPlainObject(parsed.value)) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/isDndEnabled', 'invalid', 'Request body must be a JSON object.')],
    });
  }

  const errors = collectUnknownFields(parsed.value, SETTINGS_KEYS);
  if (!('isDndEnabled' in parsed.value)) {
    errors.push(fieldError('/isDndEnabled', 'required', 'Provide isDndEnabled as a boolean.'));
  } else if (typeof parsed.value.isDndEnabled !== 'boolean') {
    errors.push(fieldError('/isDndEnabled', 'invalid', 'isDndEnabled must be a boolean.'));
  }

  if (!('dndEndsAt' in parsed.value)) {
    errors.push(fieldError('/dndEndsAt', 'required', 'Provide dndEndsAt as an RFC 3339 instant or null.'));
  } else if (parsed.value.dndEndsAt !== null && typeof parsed.value.dndEndsAt !== 'string') {
    errors.push(fieldError('/dndEndsAt', 'invalid', 'Provide dndEndsAt as an RFC 3339 instant or null.'));
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const isDndEnabled = parsed.value.isDndEnabled as boolean;
  const rawEndsAt = parsed.value.dndEndsAt as string | null;
  const nowMs = Date.now();
  let endsAtWire: string | null = null;
  let endsAtMs: number | null = null;

  if (rawEndsAt !== null) {
    if (!isDndEnabled) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/dndEndsAt', 'invalid', 'dndEndsAt must be null when DND is disabled.')],
      });
    }
    const instant = parseRfc3339(rawEndsAt);
    if (!instant) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/dndEndsAt', 'invalid', 'Use a valid RFC 3339 instant after now.')],
      });
    }
    if (instant.ms <= nowMs) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/dndEndsAt', 'invalid', 'dndEndsAt must be in the future.')],
      });
    }
    endsAtWire = instant.wireUtc;
    endsAtMs = instant.ms;
  }

  const updated = ctx.store.notifications.putSettings(
    auth.caller.orgId,
    auth.caller.userId,
    isDndEnabled,
    endsAtWire,
    endsAtMs,
    nowMs
  );
  return jsonResponse(updated, 200, ctx.requestId);
}
