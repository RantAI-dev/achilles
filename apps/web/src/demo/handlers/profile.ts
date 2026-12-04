import type { WorkingHours } from '../directoryStore';
import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  parseUuid,
  readJsonObject,
} from '../http';
import { computeMembershipStatus } from '../store';
import { type RequestContext, resolveCaller } from './auth';
import { buildDirectoryEntry } from './contacts';
import {
  isValidTimeZone,
  validateJobTitle,
  validatePatchProfileShape,
  validateWorkingHoursDomain,
} from './directoryValidate';

function workingHoursEqual(a: WorkingHours | null, b: WorkingHours | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.days.length === b.days.length &&
    a.days.every((d, i) => d === b.days[i])
  );
}

export async function handleUpdateMemberProfile(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const shapeErrors = validatePatchProfileShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const targetUserId = parseUuid(ctx.params.userId ?? '');
  if (!targetUserId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('userId', 'invalid', 'Use a valid user id.')],
    });
  }

  if (auth.caller.role !== 'owner' && auth.caller.role !== 'admin') {
    return errorResponse('permission_denied', ctx.requestId);
  }

  const errors: FieldError[] = [];
  let nextJobTitle: string | undefined;
  if ('jobTitle' in obj) {
    if (obj.jobTitle === null) {
      errors.push(fieldError('/jobTitle', 'invalid', 'Job title cannot be null.'));
    } else {
      const titleRes = validateJobTitle(obj.jobTitle as string);
      if (!titleRes.ok) errors.push(titleRes.error);
      else nextJobTitle = titleRes.value;
    }
  }

  let nextTimeZone: string | null | undefined;
  if ('timeZone' in obj) {
    if (obj.timeZone === null) {
      nextTimeZone = null;
    } else if (!isValidTimeZone(obj.timeZone as string)) {
      errors.push(fieldError('/timeZone', 'invalid', 'Use an exact IANA time zone name.'));
    } else {
      nextTimeZone = obj.timeZone as string;
    }
  }

  let nextWorkingHours: WorkingHours | null | undefined;
  if ('workingHours' in obj) {
    if (obj.workingHours === null) {
      nextWorkingHours = null;
    } else {
      const whRes = validateWorkingHoursDomain(obj.workingHours as Record<string, unknown>);
      if (!whRes.ok) errors.push(...whRes.errors);
      else nextWorkingHours = whRes.value;
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const targetMembership = ctx.store.findMembership(auth.caller.orgId, targetUserId);
  const targetUser = targetMembership ? ctx.store.users.get(targetUserId) : undefined;
  if (!targetMembership || !targetUser) {
    return errorResponse('not_found', ctx.requestId);
  }

  if (computeMembershipStatus(targetUser, targetMembership) === 'deactivated') {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Cannot update the profile of a deactivated member.',
    });
  }
  if (targetMembership.role === 'guest') {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('/userId', 'invalid', 'Guests do not have a directory profile.')],
    });
  }

  // The server validates the values first, then looks up the target, then checks the department
  // inside the transaction, so a missing department is reported alone and after the target checks.
  let nextDepartmentId: string | null | undefined;
  if ('departmentId' in obj) {
    if (obj.departmentId === null) {
      nextDepartmentId = null;
    } else {
      const parsedDept = parseUuid(obj.departmentId as string);
      const dept = parsedDept
        ? ctx.store.directory.findOrgDepartment(auth.caller.orgId, parsedDept)
        : undefined;
      if (!dept) {
        return errorResponse('invalid_request', ctx.requestId, {
          errors: [fieldError('/departmentId', 'invalid', 'Department must belong to this organization.')],
        });
      }
      nextDepartmentId = dept.id;
    }
  }

  const current = ctx.store.directory.getProfile(auth.caller.orgId, targetUserId);
  const finalProfile = {
    departmentId: nextDepartmentId !== undefined ? nextDepartmentId : current.departmentId,
    jobTitle: nextJobTitle !== undefined ? nextJobTitle : current.jobTitle,
    timeZone: nextTimeZone !== undefined ? nextTimeZone : current.timeZone,
    workingHours: nextWorkingHours !== undefined ? nextWorkingHours : current.workingHours,
  };

  const changed =
    finalProfile.departmentId !== current.departmentId ||
    finalProfile.jobTitle !== current.jobTitle ||
    finalProfile.timeZone !== current.timeZone ||
    !workingHoursEqual(finalProfile.workingHours, current.workingHours);

  if (changed) {
    ctx.store.directory.setProfile(auth.caller.orgId, targetUserId, finalProfile);
    targetMembership.updatedAt = ctx.store.nowIso();
    ctx.store.audit(auth.caller.orgId, 'member.profile_changed', 'user', targetUserId);
  }

  const entry = buildDirectoryEntry(ctx.store, auth.caller, targetUserId, { includeInvited: true });
  return jsonResponse(entry, 200, ctx.requestId);
}
