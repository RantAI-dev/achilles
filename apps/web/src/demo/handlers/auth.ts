import type { components } from '../../api/schema.gen';
import {
  buildClearSessionSetCookie,
  buildSessionSetCookie,
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  generateToken,
  getSessionCookie,
  hasControlChars,
  jsonResponse,
  noContentResponse,
  normalizeEmail,
  readJsonObject,
  trimWhitespace,
} from '../http';
import type { BrowserSessionState } from '../browserSession';
import type { DemoStore, MembershipRecord, OrgRecord, OrgRole, UserRecord } from '../store';
import { MAX_SIZE_BYTES } from './blobs';
import { MAX_MULTIPART_BYTES } from '../multipartStore';

type MeResponse = components['schemas']['MeResponse'];

export interface CallerContext {
  userId: string;
  orgId: string;
  role: OrgRole;
  user: UserRecord;
  membership: MembershipRecord;
  org: OrgRecord;
}

export interface HandlerEnv {
  store: DemoStore;
  browserSession: BrowserSessionState;
  capabilities: readonly string[];
}

export interface RequestContext extends HandlerEnv {
  pathname: string;
  rawQuery: string | undefined;
  method: string;
  init: RequestInit;
  requestId: string;
  params: Record<string, string>;
}

const MAX_LOGIN_PASSWORD_BYTES = 1024;
const MIN_PASSWORD_CHARS = 12;
const MAX_PASSWORD_CHARS = 128;
const MAX_DISPLAY_NAME_CHARS = 200;
const TOKEN_CHARS = 43;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_KEYS = new Set(['email', 'password']);
const ACCEPT_INVITE_KEYS = new Set(['token', 'password', 'displayName']);
const RESET_CONFIRM_KEYS = new Set(['token', 'password']);
const utf8Encoder = new TextEncoder();

export function buildMeResponse(
  user: UserRecord,
  org: OrgRecord,
  role: OrgRole,
  capabilities: readonly string[]
): MeResponse {
  return {
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
    },
    organization: {
      id: org.id,
      name: org.name,
      role,
    },
    capabilities: [...capabilities],
    // The demo door always has storage; its handlers enforce this same limit (handlers/blobs).
    maxUploadBytes: MAX_SIZE_BYTES,
    maxMultipartUploadBytes: MAX_MULTIPART_BYTES,
    isStorageConfigured: true,
  };
}

export function resolveCaller(
  env: HandlerEnv,
  headersInit: HeadersInit | undefined,
  requestId: string
): { ok: true; caller: CallerContext } | { ok: false; response: Response } {
  const cookie = getSessionCookie(headersInit);
  let userId: string | null = null;
  let orgId: string | null = null;

  if (cookie.present) {
    const session = env.store.sessions.get(cookie.value);
    if (!session || session.revokedAt !== null || session.expiresAt <= Date.now()) {
      return { ok: false, response: errorResponse('unauthenticated', requestId) };
    }
    userId = session.userId;
    orgId = session.orgId;
  } else {
    if (!env.browserSession.enabled || !env.browserSession.current) {
      return { ok: false, response: errorResponse('unauthenticated', requestId) };
    }
    userId = env.browserSession.current.userId;
    orgId = env.browserSession.current.orgId;
  }

  const user = env.store.users.get(userId);
  const membership = env.store.findMembership(orgId, userId);
  const org = env.store.orgs.get(orgId);
  if (!user || !membership || !org || user.status !== 'active' || membership.deactivatedAt !== null) {
    return { ok: false, response: errorResponse('unauthenticated', requestId) };
  }

  return {
    ok: true,
    caller: {
      userId: user.id,
      orgId: org.id,
      role: membership.role,
      user,
      membership,
      org,
    },
  };
}

export function validateDisplayName(
  raw: string
): { ok: true; value: string } | { ok: false; error: FieldError } {
  const trimmed = trimWhitespace(raw);
  if (trimmed.length === 0) {
    return { ok: false, error: fieldError('/displayName', 'required', 'Use 1 to 200 characters.') };
  }
  if (charLength(trimmed) > MAX_DISPLAY_NAME_CHARS) {
    return { ok: false, error: fieldError('/displayName', 'invalid', 'Use 1 to 200 characters.') };
  }
  if (hasControlChars(trimmed)) {
    return { ok: false, error: fieldError('/displayName', 'invalid', 'Control characters are not allowed.') };
  }
  return { ok: true, value: trimmed };
}

function passwordPolicyErrors(password: string): FieldError[] {
  const count = charLength(password);
  if (count < MIN_PASSWORD_CHARS) {
    return [fieldError('/password', 'too_short', 'Use at least 12 characters.')];
  }
  if (count > MAX_PASSWORD_CHARS) {
    return [fieldError('/password', 'too_long', 'Use at most 128 characters.')];
  }
  return [];
}

function invalidTokenResponse(requestId: string): Response {
  return errorResponse('invalid_request', requestId, {
    errors: [fieldError('/token', 'invalid', 'This link is not valid or has expired.')],
  });
}

function requireStringFields(
  obj: Record<string, unknown>,
  required: readonly { key: string; label: string }[],
  allowedKeys: ReadonlySet<string>
): FieldError[] {
  const errors: FieldError[] = [];
  for (const { key, label } of required) {
    if (!(key in obj)) {
      errors.push(fieldError(`/${key}`, 'required', `${label} is required.`));
    } else if (typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${label} must be a string.`));
    }
  }
  errors.push(...collectUnknownFields(obj, allowedKeys));
  return errors;
}

export function handleMe(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  const { user, org, role } = auth.caller;
  return jsonResponse(buildMeResponse(user, org, role, ctx.capabilities), 200, ctx.requestId);
}

export async function handleLogin(ctx: RequestContext): Promise<Response> {
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const errors = requireStringFields(
    obj,
    [
      { key: 'email', label: 'Email' },
      { key: 'password', label: 'Password' },
    ],
    LOGIN_KEYS
  );
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const rawEmail = obj.email as string;
  const password = obj.password as string;
  const normalized = normalizeEmail(rawEmail);

  const emailInvalid = hasControlChars(normalized) || utf8Encoder.encode(normalized).length > 254;
  const user = emailInvalid ? undefined : ctx.store.findUserByEmail(normalized);

  const passwordValid =
    password.length > 0 &&
    utf8Encoder.encode(password).length <= MAX_LOGIN_PASSWORD_BYTES &&
    user !== undefined &&
    user.status === 'active' &&
    (user.acceptAnyNonEmptyPassword ? true : user.password !== null && password === user.password);

  if (!passwordValid || !user) {
    return errorResponse('unauthenticated', ctx.requestId);
  }

  const membership = ctx.store.oldestNonDeactivatedMembership(user.id);
  const org = membership ? ctx.store.orgs.get(membership.orgId) : undefined;
  if (!membership || !org) {
    return errorResponse('unauthenticated', ctx.requestId);
  }

  const sessionToken = generateToken();
  ctx.store.createSession(sessionToken, user.id, org.id);
  if (ctx.browserSession.enabled) {
    ctx.browserSession.current = { userId: user.id, orgId: org.id };
  }

  return jsonResponse(buildMeResponse(user, org, membership.role, ctx.capabilities), 200, ctx.requestId, {
    'Set-Cookie': buildSessionSetCookie(sessionToken),
  });
}

export function handleLogout(ctx: RequestContext): Response {
  const cookie = getSessionCookie(ctx.init.headers);
  if (cookie.present) {
    ctx.store.revokeSession(cookie.value);
  } else if (ctx.browserSession.enabled) {
    ctx.browserSession.current = null;
  }

  return noContentResponse(ctx.requestId, {
    'Set-Cookie': buildClearSessionSetCookie(),
  });
}

export async function handleAcceptInvite(ctx: RequestContext): Promise<Response> {
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const errors = requireStringFields(
    obj,
    [
      { key: 'token', label: 'Token' },
      { key: 'password', label: 'Password' },
    ],
    ACCEPT_INVITE_KEYS
  );
  if ('displayName' in obj && obj.displayName !== null && typeof obj.displayName !== 'string') {
    errors.push(fieldError('/displayName', 'invalid_type', 'Display name must be a string.'));
  }
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const token = obj.token as string;
  const password = obj.password as string;
  const rawDisplayName = obj.displayName as string | null | undefined;

  const policy = passwordPolicyErrors(password);
  if (policy.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: policy });
  }

  let validatedName: string | null = null;
  if (rawDisplayName !== undefined && rawDisplayName !== null) {
    const res = validateDisplayName(rawDisplayName);
    if (!res.ok) {
      return errorResponse('invalid_request', ctx.requestId, { errors: [res.error] });
    }
    validatedName = res.value;
  }

  if (token.length !== TOKEN_CHARS || !TOKEN_RE.test(token)) {
    return invalidTokenResponse(ctx.requestId);
  }

  const now = Date.now();
  const record = ctx.store.authTokens.find(
    (t) => t.kind === 'invite' && t.token === token && t.consumedAt === null && t.expiresAt > now
  );
  if (!record) {
    return invalidTokenResponse(ctx.requestId);
  }

  const user = ctx.store.users.get(record.userId);
  if (!user || user.status !== 'invited') {
    return invalidTokenResponse(ctx.requestId);
  }

  const membership = ctx.store.oldestNonDeactivatedMembership(user.id);
  const org = membership ? ctx.store.orgs.get(membership.orgId) : undefined;
  if (!membership || !org) {
    return invalidTokenResponse(ctx.requestId);
  }

  const nowIso = ctx.store.nowIso();
  user.password = password;
  user.acceptAnyNonEmptyPassword = false;
  user.status = 'active';
  if (validatedName !== null) {
    user.displayName = validatedName;
  }
  record.consumedAt = nowIso;

  const sessionToken = generateToken();
  ctx.store.createSession(sessionToken, user.id, org.id);
  if (ctx.browserSession.enabled) {
    ctx.browserSession.current = { userId: user.id, orgId: org.id };
  }

  return jsonResponse(buildMeResponse(user, org, membership.role, ctx.capabilities), 200, ctx.requestId, {
    'Set-Cookie': buildSessionSetCookie(sessionToken),
  });
}

export async function handleConfirmPasswordReset(ctx: RequestContext): Promise<Response> {
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const errors = requireStringFields(
    obj,
    [
      { key: 'token', label: 'Token' },
      { key: 'password', label: 'Password' },
    ],
    RESET_CONFIRM_KEYS
  );
  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const token = obj.token as string;
  const password = obj.password as string;

  const policy = passwordPolicyErrors(password);
  if (policy.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: policy });
  }

  if (token.length !== TOKEN_CHARS || !TOKEN_RE.test(token)) {
    return invalidTokenResponse(ctx.requestId);
  }

  const now = Date.now();
  const record = ctx.store.authTokens.find(
    (t) => t.kind === 'password_reset' && t.token === token && t.consumedAt === null && t.expiresAt > now
  );
  if (!record) {
    return invalidTokenResponse(ctx.requestId);
  }

  const user = ctx.store.users.get(record.userId);
  if (!user || user.status !== 'active') {
    return invalidTokenResponse(ctx.requestId);
  }

  const membership = ctx.store.oldestNonDeactivatedMembership(user.id);
  if (!membership) {
    return invalidTokenResponse(ctx.requestId);
  }

  user.password = password;
  user.acceptAnyNonEmptyPassword = false;
  record.consumedAt = ctx.store.nowIso();
  ctx.store.revokeAllUserSessions(user.id);
  if (ctx.browserSession.enabled && ctx.browserSession.current?.userId === user.id) {
    ctx.browserSession.current = null;
  }

  return noContentResponse(ctx.requestId, {
    'Set-Cookie': buildClearSessionSetCookie(),
  });
}
