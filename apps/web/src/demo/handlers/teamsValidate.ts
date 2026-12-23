import {
  charLength,
  collectUnknownFields,
  type FieldError,
  fieldError,
  hasControlChars,
  parseUuid,
  trimWhitespace,
} from '../http';
import { APPEARANCE_KEYS, appearanceErrors, appearanceShapeErrors, patchedAppearance } from '../appearance';
import { computeMembershipStatus, type DemoStore } from '../store';

export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const MAX_NAME_LEN = 120;
const MAX_DESCRIPTION_LEN = 500;
const CREATE_TEAM_KEYS = new Set(['handle', 'name', 'description', 'leadId', 'memberIds', 'autoSpace', ...APPEARANCE_KEYS]);
const PATCH_TEAM_KEYS = new Set([
  'handle',
  'name',
  'description',
  'leadId',
  'autoSpace',
  'defaultSpaceId',
  ...APPEARANCE_KEYS,
]);

/** The one message every refused default Space gives, as on the server. */
export const DEFAULT_SPACE_MESSAGE = 'Choose a company Space or a Space that belongs to this team.';

export function isEligibleTeamMember(store: DemoStore, orgId: string, userId: string): boolean {
  const membership = store.findMembership(orgId, userId);
  const user = store.users.get(userId);
  if (!membership || !user) return false;
  if (membership.role === 'guest') return false;
  return computeMembershipStatus(user, membership) !== 'deactivated';
}

export function validateTeamName(raw: string): { ok: true; value: string } | { ok: false; error: FieldError } {
  const trimmed = trimWhitespace(raw);
  if (trimmed.length === 0 || charLength(trimmed) > MAX_NAME_LEN || hasControlChars(trimmed)) {
    return { ok: false, error: fieldError('/name', 'invalid', 'Use 1 to 120 characters without control characters.') };
  }
  return { ok: true, value: trimmed };
}

export function validateTeamDescription(raw: string): { ok: true; value: string } | { ok: false; error: FieldError } {
  const trimmed = trimWhitespace(raw);
  if (charLength(trimmed) > MAX_DESCRIPTION_LEN || hasControlChars(trimmed)) {
    return {
      ok: false,
      error: fieldError('/description', 'invalid', 'Use at most 500 characters without control characters.'),
    };
  }
  return { ok: true, value: trimmed };
}

export function validateCreateTeamShape(obj: Record<string, unknown>): FieldError[] {
  const errors = [...collectUnknownFields(obj, CREATE_TEAM_KEYS), ...appearanceShapeErrors(obj)];
  for (const key of ['handle', 'name', 'leadId'] as const) {
    if (!(key in obj)) {
      errors.push(fieldError(`/${key}`, 'required', `${key} is required.`));
    } else if (typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  if ('description' in obj && obj.description !== null && typeof obj.description !== 'string') {
    errors.push(fieldError('/description', 'invalid_type', 'description must be a string.'));
  }
  if ('autoSpace' in obj && obj.autoSpace !== null && typeof obj.autoSpace !== 'boolean') {
    errors.push(fieldError('/autoSpace', 'invalid_type', 'autoSpace must be a boolean.'));
  }
  if ('memberIds' in obj && obj.memberIds !== null) {
    if (!Array.isArray(obj.memberIds) || obj.memberIds.some((id) => typeof id !== 'string')) {
      errors.push(fieldError('/memberIds', 'invalid_type', 'memberIds must be an array of strings.'));
    }
  }
  return errors;
}

const LEAD_MESSAGE = 'Lead must be an active or invited non-guest member of this organization.';
const MEMBER_MESSAGE = 'Every member must be an active or invited non-guest member of this organization.';

export interface CreateTeamInput {
  handle: string;
  name: string;
  description: string;
  leadId: string;
  memberIds: string[];
  autoSpace: boolean;
  icon: string | null;
  color: string | null;
}

/**
 * The body's own rules: handle, name, description and the UUID syntax of `leadId`/`memberIds`.
 * A refused id keeps its slot as null so the caller can still judge the parsed ones; one
 * message covers a malformed id and an ineligible member alike, as before.
 */
export function validateCreateTeamPure(
  obj: Record<string, unknown>
):
  | { ok: true; value: CreateTeamInput }
  | { ok: false; errors: FieldError[]; leadId: string | null; memberIds: (string | null)[] } {
  const handle = obj.handle as string;
  const rawName = obj.name as string;
  const rawDesc = (obj.description as string | null | undefined) ?? '';
  const rawLeadId = obj.leadId as string;
  const rawMemberIds = (obj.memberIds as string[] | null | undefined) ?? [];
  const autoSpace = (obj.autoSpace as boolean | null | undefined) ?? false;

  const errors: FieldError[] = [];
  if (!HANDLE_RE.test(handle)) {
    errors.push(
      fieldError(
        '/handle',
        'invalid',
        'Use 1 to 50 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.'
      )
    );
  }
  const nameRes = validateTeamName(rawName);
  if (!nameRes.ok) errors.push(nameRes.error);
  const descRes = validateTeamDescription(rawDesc);
  if (!descRes.ok) errors.push(descRes.error);
  errors.push(...appearanceErrors(obj));

  const leadId = parseUuid(rawLeadId);
  if (!leadId) errors.push(fieldError('/leadId', 'invalid', LEAD_MESSAGE));

  const memberIds: (string | null)[] = rawMemberIds.map((rawId, idx) => {
    const parsedId = parseUuid(rawId);
    if (!parsedId) errors.push(fieldError(`/memberIds/${idx}`, 'invalid', MEMBER_MESSAGE));
    return parsedId;
  });

  if (errors.length > 0) {
    return { ok: false, errors, leadId, memberIds };
  }
  return {
    ok: true,
    value: {
      handle,
      name: nameRes.ok ? nameRes.value : '',
      description: descRes.ok ? descRes.value : '',
      leadId: leadId!,
      memberIds: memberIds as string[],
      autoSpace,
      ...patchedAppearance(obj),
    },
  };
}

/** Whether each parsed lead/member may join: active or invited, never a guest, in this org. */
export function createTeamEligibilityErrors(
  store: DemoStore,
  orgId: string,
  leadId: string | null,
  memberIds: readonly (string | null)[]
): FieldError[] {
  const errors: FieldError[] = [];
  if (leadId !== null && !isEligibleTeamMember(store, orgId, leadId)) {
    errors.push(fieldError('/leadId', 'invalid', LEAD_MESSAGE));
  }
  memberIds.forEach((userId, idx) => {
    if (userId !== null && !isEligibleTeamMember(store, orgId, userId)) {
      errors.push(fieldError(`/memberIds/${idx}`, 'invalid', MEMBER_MESSAGE));
    }
  });
  return errors;
}

/**
 * What serde rejects on `PatchTeamRequest` before the handler runs (`teams.rs:76`): unknown
 * fields and wrong types. Explicit nulls deserialize fine and fail later in the domain.
 */
export function validatePatchTeamShape(obj: Record<string, unknown>): FieldError[] {
  const errors = [...collectUnknownFields(obj, PATCH_TEAM_KEYS), ...appearanceShapeErrors(obj)];
  for (const key of ['handle', 'name', 'description', 'leadId'] as const) {
    if (key in obj && obj[key] !== null && typeof obj[key] !== 'string') {
      errors.push(fieldError(`/${key}`, 'invalid_type', `${key} must be a string.`));
    }
  }
  if ('autoSpace' in obj && obj.autoSpace !== null && typeof obj.autoSpace !== 'boolean') {
    errors.push(fieldError('/autoSpace', 'invalid_type', 'autoSpace must be a boolean.'));
  }
  if ('defaultSpaceId' in obj && obj.defaultSpaceId !== null && typeof obj.defaultSpaceId !== 'string') {
    errors.push(fieldError('/defaultSpaceId', 'invalid_type', 'defaultSpaceId must be a string.'));
  }
  return errors;
}

export function validatePatchTeamFields(
  store: DemoStore,
  orgId: string,
  obj: Record<string, unknown>
):
  | {
      ok: true;
      handle?: string;
      name?: string;
      description?: string;
      leadId?: string;
      autoSpace?: boolean;
      defaultSpaceId?: string | null;
    }
  | { ok: false; errors: FieldError[] } {
  const errors: FieldError[] = [];
  let handle: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  let leadId: string | undefined;
  let autoSpace: boolean | undefined;
  let defaultSpaceId: string | null | undefined;

  if ('handle' in obj) {
    if (obj.handle === null) errors.push(fieldError('/handle', 'invalid', 'Handle cannot be null.'));
    else if (typeof obj.handle !== 'string' || !HANDLE_RE.test(obj.handle)) {
      errors.push(
        fieldError(
          '/handle',
          'invalid',
          'Use 1 to 50 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.'
        )
      );
    } else handle = obj.handle;
  }

  if ('name' in obj) {
    if (obj.name === null) errors.push(fieldError('/name', 'invalid', 'Name cannot be null.'));
    else if (typeof obj.name !== 'string') errors.push(fieldError('/name', 'invalid_type', 'Name must be a string.'));
    else {
      const res = validateTeamName(obj.name);
      if (!res.ok) errors.push(res.error);
      else name = res.value;
    }
  }

  if ('description' in obj) {
    if (obj.description === null) errors.push(fieldError('/description', 'invalid', 'Description cannot be null.'));
    else if (typeof obj.description !== 'string') {
      errors.push(fieldError('/description', 'invalid_type', 'Description must be a string.'));
    } else {
      const res = validateTeamDescription(obj.description);
      if (!res.ok) errors.push(res.error);
      else description = res.value;
    }
  }

  if ('leadId' in obj) {
    if (obj.leadId === null) errors.push(fieldError('/leadId', 'invalid', 'Lead cannot be null.'));
    else if (typeof obj.leadId !== 'string') {
      errors.push(fieldError('/leadId', 'invalid_type', 'Lead must be a string.'));
    } else {
      const parsedLead = parseUuid(obj.leadId);
      if (!parsedLead || !isEligibleTeamMember(store, orgId, parsedLead)) {
        errors.push(
          fieldError('/leadId', 'invalid', 'Lead must be an active or invited non-guest member of this organization.')
        );
      } else leadId = parsedLead;
    }
  }

  if ('autoSpace' in obj) {
    if (obj.autoSpace === null) errors.push(fieldError('/autoSpace', 'invalid', 'autoSpace cannot be null.'));
    else if (typeof obj.autoSpace !== 'boolean') {
      errors.push(fieldError('/autoSpace', 'invalid_type', 'autoSpace must be a boolean.'));
    } else autoSpace = obj.autoSpace;
  }

  // `null` clears the link; a malformed id gets the same message as every refused Space.
  if ('defaultSpaceId' in obj) {
    if (obj.defaultSpaceId === null) defaultSpaceId = null;
    else if (typeof obj.defaultSpaceId !== 'string') {
      errors.push(fieldError('/defaultSpaceId', 'invalid_type', 'defaultSpaceId must be a string.'));
    } else {
      const parsed = parseUuid(obj.defaultSpaceId);
      if (!parsed) {
        errors.push(fieldError('/defaultSpaceId', 'invalid', DEFAULT_SPACE_MESSAGE));
      } else defaultSpaceId = parsed;
    }
  }
  errors.push(...appearanceErrors(obj));

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, handle, name, description, leadId, autoSpace, defaultSpaceId };
}
