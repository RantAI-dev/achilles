import type { components } from '../../api/schema.gen';
import {
  charLength,
  collectUnknownFields,
  errorResponse,
  type FieldError,
  fieldError,
  hasControlChars,
  isValidEmail,
  jsonResponse,
  MAX_EMAIL_BYTES,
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
  type ContactDirection,
  type ContactStatus,
  type DemoStore,
  type ExternalContactRecord,
} from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import { queueContactClosed } from '../callsClosers';
import { randomUuid } from '../../lib/randomUuid';

type DirectoryEntryResponse = components['schemas']['DirectoryEntryResponse'];
type ExternalContactResponse = components['schemas']['ExternalContact'];

const MAX_OUTGOING_PENDING = 100;
const REQUEST_CONTACT_KEYS = new Set(['email']);
const VALID_STATUSES = new Set<string>(['pending', 'accepted', 'blocked']);
const VALID_DIRECTIONS = new Set<string>(['incoming', 'outgoing']);

function requireNotGuest(caller: CallerContext, requestId: string): Response | null {
  return caller.role === 'guest' ? errorResponse('permission_denied', requestId) : null;
}

const EMPTY_PROFILE = { departmentId: null, jobTitle: '', timeZone: null, workingHours: null } as const;

export function buildDirectoryEntry(
  store: DemoStore,
  caller: CallerContext,
  targetUserId: string,
  options?: { includeInvited?: boolean }
): DirectoryEntryResponse | null {
  const membership = store.findMembership(caller.orgId, targetUserId);
  const user = store.users.get(targetUserId);
  if (!membership || !user) {
    return null;
  }
  const status = computeMembershipStatus(user, membership);
  if (status === 'deactivated' || (!options?.includeInvited && status !== 'active')) {
    return null;
  }
  if (caller.role === 'guest') {
    return {
      id: user.id,
      displayName: user.displayName,
      email: user.email,
      role: membership.role,
      managerId: null,
      teamIds: [],
      ...EMPTY_PROFILE,
    };
  }
  const teamIds = store.teamMembers
    .filter((tm) => tm.orgId === caller.orgId && tm.userId === targetUserId)
    .map((tm) => tm.teamId)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const profile = store.directory.getProfile(caller.orgId, targetUserId);

  return {
    id: user.id,
    displayName: user.displayName,
    email: user.email,
    role: membership.role,
    managerId: membership.managerId,
    teamIds,
    departmentId: profile.departmentId,
    jobTitle: profile.jobTitle,
    timeZone: profile.timeZone,
    workingHours: profile.workingHours,
  };
}

export function handleListDirectory(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const parsed = parsePageQuery(parseRawQuery(ctx.rawQuery));
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }

  const entries: DirectoryEntryResponse[] = [];
  if (auth.caller.role === 'guest') {
    const selfEntry = buildDirectoryEntry(ctx.store, auth.caller, auth.caller.userId);
    if (selfEntry) entries.push(selfEntry);
  } else {
    for (const membership of ctx.store.memberships) {
      if (membership.orgId !== auth.caller.orgId) continue;
      const entry = buildDirectoryEntry(ctx.store, auth.caller, membership.userId);
      if (entry) entries.push(entry);
    }
  }

  return jsonResponse(paginate(entries, (e) => e.id, parsed.page), 200, ctx.requestId);
}

export function handleGetDirectoryEntry(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const targetUserId = parseUuid(ctx.params.userId ?? '');
  if (!targetUserId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('userId', 'invalid', 'Use a valid user id.')],
    });
  }

  if (auth.caller.role === 'guest' && targetUserId !== auth.caller.userId) {
    return errorResponse('not_found', ctx.requestId);
  }

  const entry = buildDirectoryEntry(ctx.store, auth.caller, targetUserId);
  if (!entry) {
    return errorResponse('not_found', ctx.requestId);
  }
  return jsonResponse(entry, 200, ctx.requestId);
}

function toExternalContactResponse(store: DemoStore, row: ExternalContactRecord): ExternalContactResponse {
  let contact: ExternalContactResponse['contact'] = null;
  if (!(row.direction === 'outgoing' && row.status === 'pending') && row.contactUserId && row.contactOrgId) {
    const otherUser = store.users.get(row.contactUserId);
    const otherOrg = store.orgs.get(row.contactOrgId);
    if (otherUser && otherOrg) {
      contact = {
        userId: otherUser.id,
        displayName: otherUser.displayName,
        email: otherUser.email,
        organizationName: otherOrg.name,
      };
    }
  }
  return {
    id: row.id,
    direction: row.direction,
    status: row.status,
    email: row.contactEmail,
    contact,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function acceptPair(
  store: DemoStore,
  caller: CallerContext,
  row: ExternalContactRecord,
  requestId: string
): { ok: true; updated: ExternalContactRecord } | { ok: false; response: Response } {
  const otherUserId = row.contactUserId;
  const otherOrgId = row.contactOrgId;
  if (!otherUserId || !otherOrgId) {
    return {
      ok: false,
      response: errorResponse('conflict', requestId, { message: 'This contact request can no longer be accepted.' }),
    };
  }

  const otherMembership = store.findMembership(otherOrgId, otherUserId);
  const otherUser = store.users.get(otherUserId);
  if (
    !otherMembership ||
    !otherUser ||
    computeMembershipStatus(otherUser, otherMembership) !== 'active' ||
    otherMembership.role === 'guest'
  ) {
    return {
      ok: false,
      response: errorResponse('conflict', requestId, { message: 'This contact request can no longer be accepted.' }),
    };
  }

  const counterpart = store.externalContacts.find(
    (c) =>
      c.orgId === otherOrgId &&
      c.userId === otherUserId &&
      c.contactUserId === caller.userId &&
      c.contactOrgId === caller.orgId &&
      c.direction === 'outgoing' &&
      c.status === 'pending'
  );
  if (!counterpart) {
    return {
      ok: false,
      response: errorResponse('conflict', requestId, { message: 'This contact request can no longer be accepted.' }),
    };
  }

  const now = store.nowIso();
  counterpart.status = 'accepted';
  counterpart.updatedAt = now;
  row.status = 'accepted';
  row.updatedAt = now;
  store.audit(caller.orgId, 'contact.accepted', 'contact_connection', row.id);

  return { ok: true, updated: row };
}

function deleteCounterpart(store: DemoStore, caller: CallerContext, otherUserId: string, otherOrgId: string): void {
  store.externalContacts = store.externalContacts.filter(
    (c) =>
      !(
        c.orgId === otherOrgId &&
        c.userId === otherUserId &&
        c.contactUserId === caller.userId &&
        c.contactOrgId === caller.orgId &&
        (c.status === 'pending' || c.status === 'accepted')
      )
  );
}

export function handleListExternalContacts(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  // The server parses the whole query in the handler, before the service's guest check
  // (org/external.rs:193), so a bad value is 400 even for a guest.
  const query = parseRawQuery(ctx.rawQuery);
  const pageResult = parsePageQuery(query, { strictDecodeKeys: ['limit', 'cursor'] });
  const errors: FieldError[] = pageResult.ok ? [] : [...pageResult.errors];

  let statusFilter: ContactStatus | null = null;
  if (query.invalidKeys.has('status')) {
    errors.push(fieldError('status', 'invalid', 'Use a valid query value.'));
  } else if (query.values.has('status')) {
    const raw = query.values.get('status') ?? '';
    if (!VALID_STATUSES.has(raw)) {
      errors.push(fieldError('status', 'invalid', 'Use pending, accepted, or blocked.'));
    } else {
      statusFilter = raw as ContactStatus;
    }
  }

  let directionFilter: ContactDirection | null = null;
  if (query.invalidKeys.has('direction')) {
    errors.push(fieldError('direction', 'invalid', 'Use a valid query value.'));
  } else if (query.values.has('direction')) {
    const raw = query.values.get('direction') ?? '';
    if (!VALID_DIRECTIONS.has(raw)) {
      errors.push(fieldError('direction', 'invalid', 'Use incoming or outgoing.'));
    } else {
      directionFilter = raw as ContactDirection;
    }
  }

  if (errors.length > 0 || !pageResult.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const rows = ctx.store.externalContacts
    .filter(
      (c) =>
        c.orgId === auth.caller.orgId &&
        c.userId === auth.caller.userId &&
        (statusFilter === null || c.status === statusFilter) &&
        (directionFilter === null || c.direction === directionFilter)
    )
    .map((c) => toExternalContactResponse(ctx.store, c));

  return jsonResponse(paginate(rows, (r) => r.id, pageResult.page), 200, ctx.requestId);
}

export async function handleRequestExternalContact(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const shapeErrors = collectUnknownFields(obj, REQUEST_CONTACT_KEYS);
  if (!('email' in obj)) {
    shapeErrors.push(fieldError('/email', 'required', 'Email is required.'));
  } else if (typeof obj.email !== 'string') {
    shapeErrors.push(fieldError('/email', 'invalid_type', 'Email must be a string.'));
  }
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const trimmed = trimWhitespace(obj.email as string);
  const normalized = normalizeEmail(trimmed);
  if (
    trimmed.length === 0 ||
    charLength(trimmed) > MAX_EMAIL_BYTES ||
    hasControlChars(trimmed) ||
    !isValidEmail(normalized)
  ) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/email', 'invalid', 'Use a valid email address.')],
    });
  }

  const targetUser = ctx.store.findUserByEmail(normalized);
  if (targetUser && targetUser.id === auth.caller.userId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/email', 'invalid', 'You cannot add your own email address.')],
    });
  }

  if (targetUser) {
    const colleague = ctx.store.findMembership(auth.caller.orgId, targetUser.id);
    if (colleague && computeMembershipStatus(targetUser, colleague) === 'active') {
      return errorResponse('conflict', ctx.requestId, {
        message: 'This person is already a member of your organization.',
      });
    }
  }

  const existing =
    ctx.store.externalContacts.find(
      (c) =>
        c.orgId === auth.caller.orgId &&
        c.userId === auth.caller.userId &&
        c.contactEmailNormalized === normalized
    ) ??
    (targetUser
      ? ctx.store.externalContacts.find(
          (c) =>
            c.orgId === auth.caller.orgId &&
            c.userId === auth.caller.userId &&
            c.contactUserId === targetUser.id
        )
      : undefined);

  if (existing) {
    if (existing.direction === 'outgoing' && existing.status === 'pending') {
      return jsonResponse(toExternalContactResponse(ctx.store, existing), 202, ctx.requestId);
    }
    if (existing.direction === 'incoming' && existing.status === 'pending') {
      const accepted = acceptPair(ctx.store, auth.caller, existing, ctx.requestId);
      if (!accepted.ok) return accepted.response;
      return jsonResponse(toExternalContactResponse(ctx.store, accepted.updated), 200, ctx.requestId);
    }
    return errorResponse('conflict', ctx.requestId, {
      message: 'A contact connection already exists for this address.',
    });
  }

  const pendingCount = ctx.store.externalContacts.filter(
    (c) =>
      c.orgId === auth.caller.orgId &&
      c.userId === auth.caller.userId &&
      c.direction === 'outgoing' &&
      c.status === 'pending'
  ).length;
  if (pendingCount >= MAX_OUTGOING_PENDING) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'You have reached the limit of pending outgoing contact requests.',
    });
  }

  let contactUserId: string | null = null;
  let contactOrgId: string | null = null;
  if (targetUser) {
    const recipientMembership = ctx.store.oldestActiveMembership(targetUser.id);
    if (
      recipientMembership &&
      recipientMembership.role !== 'guest' &&
      recipientMembership.orgId !== auth.caller.orgId
    ) {
      const hasNonShadow = ctx.store.externalContacts.some(
        (c) => c.userId === targetUser.id && c.contactUserId === auth.caller.userId
      );
      if (!hasNonShadow) {
        contactUserId = targetUser.id;
        contactOrgId = recipientMembership.orgId;
      }
    }
  }

  const now = ctx.store.nowIso();
  const outgoing: ExternalContactRecord = {
    id: randomUuid(),
    orgId: auth.caller.orgId,
    userId: auth.caller.userId,
    contactUserId,
    contactOrgId,
    contactEmail: trimmed,
    contactEmailNormalized: normalized,
    direction: 'outgoing',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.externalContacts.push(outgoing);

  if (contactUserId && contactOrgId) {
    // Replace any shadow row the recipient already holds for the caller's address.
    ctx.store.externalContacts = ctx.store.externalContacts.filter(
      (c) =>
        !(
          c.orgId === contactOrgId &&
          c.userId === contactUserId &&
          c.contactUserId === null &&
          c.contactEmailNormalized === auth.caller.user.emailNormalized
        )
    );
    ctx.store.externalContacts.push({
      id: randomUuid(),
      orgId: contactOrgId,
      userId: contactUserId,
      contactUserId: auth.caller.userId,
      contactOrgId: auth.caller.orgId,
      contactEmail: auth.caller.user.email,
      contactEmailNormalized: auth.caller.user.emailNormalized,
      direction: 'incoming',
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    });
  }

  ctx.store.audit(auth.caller.orgId, 'contact.requested', 'contact_connection', outgoing.id);
  return jsonResponse(toExternalContactResponse(ctx.store, outgoing), 202, ctx.requestId);
}

function resolveOwnedContact(
  ctx: RequestContext
): { ok: true; caller: CallerContext; row: ExternalContactRecord } | { ok: false; response: Response } {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth;
  // The server parses the path id in the handler, before the service's guest check
  // (org/external.rs:263, 295, 326).
  const id = parseUuid(ctx.params.id ?? '');
  if (!id) {
    return {
      ok: false,
      response: errorResponse('invalid_request', ctx.requestId, {
        errors: [fieldError('id', 'invalid', 'Use a valid identifier.')],
      }),
    };
  }

  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return { ok: false, response: denied };

  const row = ctx.store.externalContacts.find(
    (c) => c.id === id && c.orgId === auth.caller.orgId && c.userId === auth.caller.userId
  );
  if (!row) {
    return { ok: false, response: errorResponse('not_found', ctx.requestId) };
  }
  return { ok: true, caller: auth.caller, row };
}

export function handleAcceptExternalContact(ctx: RequestContext): Response {
  const resolved = resolveOwnedContact(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, row } = resolved;

  if (row.direction !== 'incoming' || row.status !== 'pending') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Only a pending incoming contact request can be accepted.',
    });
  }

  const accepted = acceptPair(ctx.store, caller, row, ctx.requestId);
  if (!accepted.ok) return accepted.response;
  return jsonResponse(toExternalContactResponse(ctx.store, accepted.updated), 200, ctx.requestId);
}

export function handleBlockExternalContact(ctx: RequestContext): Response {
  const resolved = resolveOwnedContact(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, row } = resolved;

  const allowed =
    (row.direction === 'incoming' && row.status === 'pending') || row.status === 'accepted';
  if (!allowed || !row.contactUserId || !row.contactOrgId) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This contact connection cannot be blocked.',
    });
  }

  row.status = 'blocked';
  row.updatedAt = ctx.store.nowIso();
  deleteCounterpart(ctx.store, caller, row.contactUserId, row.contactOrgId);
  queueContactClosed(ctx.store, caller, { orgId: row.contactOrgId, userId: row.contactUserId });
  ctx.store.audit(caller.orgId, 'contact.blocked', 'contact_connection', row.id);

  return jsonResponse(toExternalContactResponse(ctx.store, row), 200, ctx.requestId);
}

export function handleDeleteExternalContact(ctx: RequestContext): Response {
  const resolved = resolveOwnedContact(ctx);
  if (!resolved.ok) return resolved.response;
  const { caller, row } = resolved;

  ctx.store.externalContacts = ctx.store.externalContacts.filter((c) => c.id !== row.id);
  if (row.contactUserId && row.contactOrgId && (row.status === 'pending' || row.status === 'accepted')) {
    deleteCounterpart(ctx.store, caller, row.contactUserId, row.contactOrgId);
  }
  if (row.contactUserId && row.contactOrgId && row.status === 'accepted') {
    queueContactClosed(ctx.store, caller, { orgId: row.contactOrgId, userId: row.contactUserId });
  }
  ctx.store.audit(caller.orgId, 'contact.removed', 'contact_connection', row.id);

  return noContentResponse(ctx.requestId);
}
