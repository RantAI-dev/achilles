import type { components } from '../../api/schema.gen';
import {
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  generateToken,
  isValidEmail,
  jsonResponse,
  noContentResponse,
  normalizeEmail,
  paginate,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
  trimWhitespace,
} from '../http';
import {
  computeMembershipStatus,
  type DemoStore,
  type MembershipRecord,
  type OrgRole,
  type UserRecord,
} from '../store';
import { type CallerContext, type RequestContext, resolveCaller, validateDisplayName } from './auth';
import { publishMemberUpdatedForUser } from './chatEvents';
import { publishShareLinkOpenerHints } from '../accessRevokedEvents';
import { handOverOwnedChannels } from './chatRoles';
import { queueMemberDeactivated } from '../callsClosers';
import { randomUuid } from '../../lib/randomUuid';

type AdminUserResponse = components['schemas']['AdminUserResponse'];

const INVITE_ROLES = new Set<string>(['owner', 'admin', 'member', 'guest']);
const INVITE_KEYS = new Set(['email', 'displayName', 'role']);
const SET_MANAGER_KEYS = new Set(['managerId']);
const MAX_CYCLE_DEPTH = 1000;

function requireOrgAdmin(caller: CallerContext, requestId: string): Response | null {
  if (caller.role === 'owner' || caller.role === 'admin') {
    return null;
  }
  return errorResponse('permission_denied', requestId);
}

function canInviteRole(callerRole: OrgRole, inviteRole: OrgRole): boolean {
  if (callerRole === 'owner') return true;
  if (callerRole === 'admin') return inviteRole !== 'owner';
  return false;
}

function canManageTargetRole(callerRole: OrgRole, targetRole: OrgRole): boolean {
  if (callerRole === 'owner') return true;
  if (callerRole === 'admin') return targetRole === 'member' || targetRole === 'guest';
  return false;
}

function toAdminUserResponse(user: UserRecord, membership: MembershipRecord): AdminUserResponse {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: membership.role,
    status: computeMembershipStatus(user, membership),
    managerId: membership.managerId,
    createdAt: membership.createdAt,
  };
}

function createsManagerCycle(
  store: DemoStore,
  orgId: string,
  targetUserId: string,
  managerId: string
): boolean {
  let current: string | null = managerId;
  for (let depth = 1; depth <= MAX_CYCLE_DEPTH && current !== null; depth += 1) {
    if (current === targetUserId || depth >= MAX_CYCLE_DEPTH) {
      return true;
    }
    const nextMembership = store.findMembership(orgId, current);
    current = nextMembership ? nextMembership.managerId : null;
  }
  return false;
}

export function handleListAdminUsers(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  // admin.rs list_users parses the page before the service checks the role.
  const query = parseRawQuery(ctx.rawQuery);
  const parsed = parsePageQuery(query);
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }
  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const rows: AdminUserResponse[] = [];
  for (const membership of ctx.store.memberships) {
    if (membership.orgId !== auth.caller.orgId) continue;
    const user = ctx.store.users.get(membership.userId);
    if (!user) continue;
    rows.push(toAdminUserResponse(user, membership));
  }

  const page = paginate(rows, (row) => row.id, parsed.page);
  return jsonResponse(page, 200, ctx.requestId);
}

export async function handleInviteUser(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }

  const shapeErrors: FieldError[] = [];
  if (!('email' in obj)) {
    shapeErrors.push(fieldError('/email', 'required', 'Email is required.'));
  } else if (typeof obj.email !== 'string') {
    shapeErrors.push(fieldError('/email', 'invalid_type', 'Email must be a string.'));
  }
  if (!('displayName' in obj)) {
    shapeErrors.push(fieldError('/displayName', 'required', 'Display name is required.'));
  } else if (typeof obj.displayName !== 'string') {
    shapeErrors.push(fieldError('/displayName', 'invalid_type', 'Display name must be a string.'));
  }
  if (!('role' in obj)) {
    shapeErrors.push(fieldError('/role', 'required', 'Role is required.'));
  } else if (typeof obj.role !== 'string' || !INVITE_ROLES.has(obj.role)) {
    shapeErrors.push(fieldError('/role', 'invalid', 'Use owner, admin, member, or guest.'));
  }
  shapeErrors.push(...collectUnknownFields(obj, INVITE_KEYS));
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const role = obj.role as OrgRole;
  if (!canInviteRole(auth.caller.role, role)) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const domainErrors: FieldError[] = [];
  const nameResult = validateDisplayName(obj.displayName as string);
  if (!nameResult.ok) {
    domainErrors.push(nameResult.error);
  }
  const trimmedEmail = trimWhitespace(obj.email as string);
  const normalizedEmail = normalizeEmail(trimmedEmail);
  if (!isValidEmail(normalizedEmail)) {
    domainErrors.push(fieldError('/email', 'invalid', 'Use a valid email address.'));
  }
  if (domainErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: domainErrors });
  }

  if (ctx.store.findUserByEmail(normalizedEmail)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This email address already belongs to a user.',
    });
  }

  const userId = randomUuid();
  const now = ctx.store.nowIso();
  const user: UserRecord = {
    id: userId,
    email: trimmedEmail,
    emailNormalized: normalizedEmail,
    displayName: nameResult.ok ? nameResult.value : '',
    status: 'invited',
    password: null,
    acceptAnyNonEmptyPassword: false,
  };
  const membership: MembershipRecord = {
    id: randomUuid(),
    orgId: auth.caller.orgId,
    userId,
    role,
    managerId: null,
    deactivatedAt: null,
    createdAt: now,
    updatedAt: now,
    createdSeq: ctx.store.nextSeq(),
  };

  ctx.store.users.set(userId, user);
  ctx.store.userIdsByEmail.set(normalizedEmail, userId);
  ctx.store.memberships.push(membership);
  ctx.store.createAuthToken(userId, 'invite', generateToken());
  ctx.store.audit(auth.caller.orgId, 'member.invited', 'user', userId);

  return jsonResponse(toAdminUserResponse(user, membership), 201, ctx.requestId);
}

function resolveAdminTarget(
  ctx: RequestContext
):
  | { ok: true; caller: CallerContext; targetUser: UserRecord; targetMembership: MembershipRecord }
  | { ok: false; response: Response } {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth;
  // admin.rs parses the path id in the handler, before the service checks the role.
  const targetUserId = parseUuid(ctx.params.userId ?? '');
  if (!targetUserId) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('userId', 'invalid', 'Use a valid user id.')],
      }),
    };
  }
  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return { ok: false, response: denied };

  const targetMembership = ctx.store.findMembership(auth.caller.orgId, targetUserId);
  const targetUser = targetMembership ? ctx.store.users.get(targetUserId) : undefined;
  if (!targetMembership || !targetUser) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }

  return { ok: true, caller: auth.caller, targetUser, targetMembership };
}

export function handleDeactivateUser(ctx: RequestContext): Response {
  const resolved = resolveAdminTarget(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, targetUser, targetMembership } = resolved;

  if (targetMembership.userId === caller.userId) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'You cannot deactivate your own membership.',
    });
  }
  if (!canManageTargetRole(caller.role, targetMembership.role)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  const status = computeMembershipStatus(targetUser, targetMembership);
  if (status === 'deactivated') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This member is already deactivated.',
    });
  }
  if (targetMembership.role === 'owner' && status === 'active') {
    const activeOwners = ctx.store.memberships.filter((m) => {
      if (m.orgId !== caller.orgId || m.role !== 'owner') return false;
      const u = ctx.store.users.get(m.userId);
      return u !== undefined && computeMembershipStatus(u, m) === 'active';
    }).length;
    if (activeOwners < 2) {
      return errorResponse('conflict', ctx.requestId, {
        message: 'The organization must keep at least one active owner.',
      });
    }
  }

  const now = ctx.store.nowIso();
  targetMembership.deactivatedAt = now;
  targetMembership.updatedAt = now;
  ctx.store.revokeOrgSessions(targetUser.id, caller.orgId);
  // The browser demo's own sign-in ends with the membership too, as a cookie session does.
  const acting = ctx.browserSession.current;
  if (acting?.userId === targetUser.id && acting.orgId === caller.orgId) ctx.browserSession.current = null;
  ctx.store.audit(caller.orgId, 'member.deactivated', 'user', targetUser.id);
  handOverOwnedChannels(ctx.store, caller.orgId, targetUser.id);
  // Their live share links stop working with the membership: open tabs re-read at once.
  publishShareLinkOpenerHints(ctx.store, caller.orgId, [targetUser.id]);
  queueMemberDeactivated(ctx.store, caller.orgId, targetUser.id);
  publishMemberUpdatedForUser(ctx.store, caller.orgId, targetUser.id, false);

  return jsonResponse(toAdminUserResponse(targetUser, targetMembership), 200, ctx.requestId);
}

export function handleReactivateUser(ctx: RequestContext): Response {
  const resolved = resolveAdminTarget(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, targetUser, targetMembership } = resolved;

  if (targetMembership.userId === caller.userId) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'You cannot reactivate your own membership.',
    });
  }
  if (!canManageTargetRole(caller.role, targetMembership.role)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (targetMembership.deactivatedAt === null) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This member is not deactivated.',
    });
  }

  targetMembership.deactivatedAt = null;
  targetMembership.updatedAt = ctx.store.nowIso();
  ctx.store.audit(caller.orgId, 'member.reactivated', 'user', targetUser.id);
  publishMemberUpdatedForUser(ctx.store, caller.orgId, targetUser.id, true);

  return jsonResponse(toAdminUserResponse(targetUser, targetMembership), 200, ctx.requestId);
}

export function handleIssuePasswordReset(ctx: RequestContext): Response {
  const resolved = resolveAdminTarget(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, targetUser, targetMembership } = resolved;

  if (targetMembership.userId === caller.userId) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'You cannot issue a password reset for yourself.',
    });
  }
  if (!canManageTargetRole(caller.role, targetMembership.role)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (computeMembershipStatus(targetUser, targetMembership) !== 'active') {
    return errorResponse('not_found', ctx.requestId);
  }

  const inAnotherOrg = ctx.store.memberships.some(
    (m) => m.userId === targetUser.id && m.orgId !== caller.orgId
  );
  if (inAnotherOrg) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const now = ctx.store.nowIso();
  for (const token of ctx.store.authTokens) {
    if (token.userId === targetUser.id && token.kind === 'password_reset' && token.consumedAt === null) {
      token.consumedAt = now;
    }
  }
  ctx.store.createAuthToken(targetUser.id, 'password_reset', generateToken());
  ctx.store.audit(caller.orgId, 'member.password_reset_issued', 'user', targetUser.id);

  return noContentResponse(ctx.requestId);
}

export function handleResendInvite(ctx: RequestContext): Response {
  const resolved = resolveAdminTarget(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, targetUser, targetMembership } = resolved;

  if (!canManageTargetRole(caller.role, targetMembership.role)) {
    return errorResponse('permission_denied', ctx.requestId);
  }
  if (computeMembershipStatus(targetUser, targetMembership) !== 'invited') {
    return errorResponse('invite_not_pending', ctx.requestId);
  }

  const inAnotherOrg = ctx.store.memberships.some(
    (m) => m.userId === targetUser.id && m.orgId !== caller.orgId
  );
  if (inAnotherOrg) {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const limit = ctx.store.attemptInviteResend(targetUser.id);
  if (!limit.ok) {
    return errorResponse('rate_limited', ctx.requestId, { retryAfter: limit.retryAfterSeconds });
  }

  const now = ctx.store.nowIso();
  for (const token of ctx.store.authTokens) {
    if (token.userId === targetUser.id && token.kind === 'invite' && token.consumedAt === null) {
      token.consumedAt = now;
    }
  }
  ctx.store.createAuthToken(targetUser.id, 'invite', generateToken());
  ctx.store.audit(caller.orgId, 'member.invite_resent', 'user', targetUser.id);

  return noContentResponse(ctx.requestId);
}

export async function handleSetManager(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const targetUserId = parseUuid(ctx.params.userId ?? '');
  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }

  if (!targetUserId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('userId', 'invalid', 'Use a valid user id.')],
    });
  }

  const bodyErrors = collectUnknownFields(obj, SET_MANAGER_KEYS);
  if (!('managerId' in obj)) {
    bodyErrors.push(fieldError('/managerId', 'required', 'Provide managerId as a user id or null.'));
  } else if (obj.managerId !== null && typeof obj.managerId !== 'string') {
    bodyErrors.push(fieldError('/managerId', 'invalid', 'Use a valid user id or null.'));
  }
  if (bodyErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: bodyErrors });
  }

  let parsedManagerId: string | null = null;
  if (typeof obj.managerId === 'string') {
    parsedManagerId = parseUuid(obj.managerId);
    if (!parsedManagerId) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/managerId', 'invalid', 'Use a valid user id or null.')],
      });
    }
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const targetMembership = ctx.store.findMembership(auth.caller.orgId, targetUserId);
  const targetUser = targetMembership ? ctx.store.users.get(targetUserId) : undefined;
  if (!targetMembership || !targetUser) {
    return errorResponse('not_found', ctx.requestId);
  }

  if (computeMembershipStatus(targetUser, targetMembership) === 'deactivated') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Cannot change the manager of a deactivated member.',
    });
  }
  if (targetMembership.role === 'guest') {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/managerId', 'invalid', 'Guests cannot have a manager.')],
    });
  }

  if (parsedManagerId !== null) {
    const managerMembership = ctx.store.findMembership(auth.caller.orgId, parsedManagerId);
    const managerUser = managerMembership ? ctx.store.users.get(parsedManagerId) : undefined;
    const managerEligible =
      managerMembership !== undefined &&
      managerUser !== undefined &&
      managerMembership.role !== 'guest' &&
      computeMembershipStatus(managerUser, managerMembership) === 'active';

    if (!managerEligible) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [
          fieldError('/managerId', 'invalid', 'Manager must be an active, non-guest member of this organization.'),
        ],
      });
    }
    if (parsedManagerId === targetUserId) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/managerId', 'invalid', 'A member cannot be their own manager.')],
      });
    }
    if (createsManagerCycle(ctx.store, auth.caller.orgId, targetUserId, parsedManagerId)) {
      return errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('/managerId', 'invalid', 'Reporting lines cannot form a cycle.')],
      });
    }
  }

  if (targetMembership.managerId !== parsedManagerId) {
    targetMembership.managerId = parsedManagerId;
    targetMembership.updatedAt = ctx.store.nowIso();
    ctx.store.audit(auth.caller.orgId, 'member.manager_changed', 'user', targetUserId);
  }

  return jsonResponse(toAdminUserResponse(targetUser, targetMembership), 200, ctx.requestId);
}
