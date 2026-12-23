import type { components } from '../../api/schema.gen';
import { appearanceErrors, appearanceFields, changedAppearance, patchedAppearance } from '../appearance';
import type { DepartmentRecord } from '../directoryStore';
import {
  errorResponse,
  type FieldError,
  fieldError,
  jsonResponse,
  noContentResponse,
  paginate,
  parsePageQuery,
  parseRawQuery,
  parseUuid,
  readJsonObject,
} from '../http';
import { computeMembershipStatus, type DemoStore } from '../store';
import { type CallerContext, type RequestContext, resolveCaller } from './auth';
import {
  MAX_DEPARTMENT_DEPTH,
  MAX_DEPARTMENTS_PER_ORG,
  validateCreateDepartmentShape,
  validatePatchDepartmentShape,
} from './directoryValidate';
import { isEligibleTeamMember, validateTeamName } from './teamsValidate';
import { randomUuid } from '../../lib/randomUuid';

type DepartmentResponse = components['schemas']['DepartmentResponse'];

function requireNotGuest(caller: CallerContext, requestId: string): Response | null {
  return caller.role === 'guest' ? errorResponse('permission_denied', requestId) : null;
}

function requireOrgAdmin(caller: CallerContext, requestId: string): Response | null {
  if (caller.role === 'owner' || caller.role === 'admin') return null;
  return errorResponse('permission_denied', requestId);
}

function resolveHeadId(store: DemoStore, orgId: string, headId: string | null): string | null {
  if (headId === null) return null;
  const membership = store.findMembership(orgId, headId);
  const user = store.users.get(headId);
  if (!membership || !user || computeMembershipStatus(user, membership) === 'deactivated') {
    return null;
  }
  return headId;
}

function toDepartmentResponse(store: DemoStore, dept: DepartmentRecord): DepartmentResponse {
  return {
    id: dept.id,
    name: dept.name,
    parentId: dept.parentId,
    headId: resolveHeadId(store, dept.orgId, dept.headId),
    memberCount: store.directory.countDepartmentEligibleMembers(store, dept.orgId, dept.id),
    ...appearanceFields(dept),
    createdAt: dept.createdAt,
    updatedAt: dept.updatedAt,
  };
}

function hasSiblingWithName(
  store: DemoStore,
  orgId: string,
  parentId: string | null,
  name: string,
  excludeDeptId?: string
): boolean {
  for (const dept of store.directory.departments.values()) {
    if (
      dept.orgId === orgId &&
      dept.id !== excludeDeptId &&
      dept.parentId === parentId &&
      dept.name === name
    ) {
      return true;
    }
  }
  return false;
}

export function handleListDepartments(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;
  // The server parses the page query in the handler, before the service's guest and lookup checks.
  const parsed = parsePageQuery(parseRawQuery(ctx.rawQuery), { strictDecodeKeys: ['limit', 'cursor'] });
  if (!parsed.ok) {
    return errorResponse('invalid_request', ctx.requestId, { errors: parsed.errors });
  }
  const denied = requireNotGuest(auth.caller, ctx.requestId);
  if (denied) return denied;

  const rows: DepartmentResponse[] = [];
  for (const dept of ctx.store.directory.departments.values()) {
    if (dept.orgId === auth.caller.orgId) {
      rows.push(toDepartmentResponse(ctx.store, dept));
    }
  }

  return jsonResponse(paginate(rows, (d) => d.id, parsed.page), 200, ctx.requestId);
}

export async function handleCreateDepartment(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const shapeErrors = validateCreateDepartmentShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const errors: FieldError[] = appearanceErrors(obj);
  const nameRes = validateTeamName(obj.name as string);
  if (!nameRes.ok) errors.push(nameRes.error);

  let parentId: string | null = null;
  if (obj.parentId !== undefined && obj.parentId !== null) {
    const parsedParent = parseUuid(obj.parentId as string);
    const parent = parsedParent
      ? ctx.store.directory.findOrgDepartment(auth.caller.orgId, parsedParent)
      : undefined;
    if (!parent) {
      errors.push(fieldError('/parentId', 'invalid', 'Parent department must belong to this organization.'));
    } else if (ctx.store.directory.departmentDepth(auth.caller.orgId, parent.id) >= MAX_DEPARTMENT_DEPTH) {
      errors.push(
        fieldError('/parentId', 'invalid', `Department tree depth cannot exceed ${MAX_DEPARTMENT_DEPTH} levels.`)
      );
    } else {
      parentId = parent.id;
    }
  }

  let headId: string | null = null;
  if (obj.headId !== undefined && obj.headId !== null) {
    const parsedHead = parseUuid(obj.headId as string);
    if (!parsedHead || !isEligibleTeamMember(ctx.store, auth.caller.orgId, parsedHead)) {
      errors.push(
        fieldError('/headId', 'invalid', 'Department head must be an active or invited non-guest member.')
      );
    } else {
      headId = parsedHead;
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  if (ctx.store.directory.countOrgDepartments(auth.caller.orgId) >= MAX_DEPARTMENTS_PER_ORG) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'This organization has reached the maximum number of departments.',
    });
  }

  const finalName = nameRes.ok ? nameRes.value : '';
  if (hasSiblingWithName(ctx.store, auth.caller.orgId, parentId, finalName)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'A sibling department with this name already exists.',
    });
  }

  const now = ctx.store.nowIso();
  const dept: DepartmentRecord = {
    id: randomUuid(),
    orgId: auth.caller.orgId,
    name: finalName,
    parentId,
    headId,
    ...patchedAppearance(obj),
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.directory.departments.set(dept.id, dept);
  ctx.store.audit(auth.caller.orgId, 'department.created', 'department', dept.id);

  return jsonResponse(toDepartmentResponse(ctx.store, dept), 201, ctx.requestId);
}

export async function handleUpdateDepartment(ctx: RequestContext): Promise<Response> {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const obj = await readJsonObject(ctx.init.body);
  if (!obj) {
    return errorResponse('invalid_request', ctx.requestId);
  }
  const shapeErrors = validatePatchDepartmentShape(obj);
  if (shapeErrors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors: shapeErrors });
  }

  const deptId = parseUuid(ctx.params.departmentId ?? '');
  if (!deptId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('departmentId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const dept = ctx.store.directory.findOrgDepartment(auth.caller.orgId, deptId);
  if (!dept) {
    return errorResponse('not_found', ctx.requestId);
  }

  const errors: FieldError[] = appearanceErrors(obj);
  let nextName: string | undefined;
  if ('name' in obj) {
    if (obj.name === null) {
      errors.push(fieldError('/name', 'invalid', 'Name cannot be null.'));
    } else {
      const nameRes = validateTeamName(obj.name as string);
      if (!nameRes.ok) errors.push(nameRes.error);
      else nextName = nameRes.value;
    }
  }

  let nextParentId: string | null | undefined;
  if ('parentId' in obj) {
    if (obj.parentId === null) {
      nextParentId = null;
    } else {
      const parsedParent = parseUuid(obj.parentId as string);
      const parent = parsedParent
        ? ctx.store.directory.findOrgDepartment(auth.caller.orgId, parsedParent)
        : undefined;
      if (!parent) {
        errors.push(fieldError('/parentId', 'invalid', 'Parent department must belong to this organization.'));
      } else if (ctx.store.directory.isDepartmentDescendantOrSelf(auth.caller.orgId, dept.id, parent.id)) {
        errors.push(fieldError('/parentId', 'invalid', 'Department hierarchy cannot contain cycles.'));
      } else {
        const parentDepth = ctx.store.directory.departmentDepth(auth.caller.orgId, parent.id);
        const subtreeHeight = ctx.store.directory.departmentSubtreeHeight(auth.caller.orgId, dept.id);
        if (parentDepth + subtreeHeight > MAX_DEPARTMENT_DEPTH) {
          errors.push(
            fieldError('/parentId', 'invalid', `Department tree depth cannot exceed ${MAX_DEPARTMENT_DEPTH} levels.`)
          );
        } else {
          nextParentId = parent.id;
        }
      }
    }
  }

  let nextHeadId: string | null | undefined;
  if ('headId' in obj) {
    if (obj.headId === null) {
      nextHeadId = null;
    } else {
      const parsedHead = parseUuid(obj.headId as string);
      if (!parsedHead || !isEligibleTeamMember(ctx.store, auth.caller.orgId, parsedHead)) {
        errors.push(
          fieldError('/headId', 'invalid', 'Department head must be an active or invited non-guest member.')
        );
      } else {
        nextHeadId = parsedHead;
      }
    }
  }

  if (errors.length > 0) {
    return errorResponse('invalid_request', ctx.requestId, { errors });
  }

  const finalName = nextName ?? dept.name;
  const finalParentId = nextParentId !== undefined ? nextParentId : dept.parentId;
  const finalHeadId = nextHeadId !== undefined ? nextHeadId : dept.headId;

  const appearance = patchedAppearance(obj, dept);

  const changed =
    finalName !== dept.name ||
    finalParentId !== dept.parentId ||
    finalHeadId !== dept.headId ||
    changedAppearance(dept, appearance).length > 0;
  if (!changed) {
    return jsonResponse(toDepartmentResponse(ctx.store, dept), 200, ctx.requestId);
  }

  if (hasSiblingWithName(ctx.store, auth.caller.orgId, finalParentId, finalName, dept.id)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'A sibling department with this name already exists.',
    });
  }

  dept.name = finalName;
  dept.parentId = finalParentId;
  dept.headId = finalHeadId;
  Object.assign(dept, appearance);
  dept.updatedAt = ctx.store.nowIso();
  ctx.store.audit(auth.caller.orgId, 'department.updated', 'department', dept.id);

  return jsonResponse(toDepartmentResponse(ctx.store, dept), 200, ctx.requestId);
}

export function handleDeleteDepartment(ctx: RequestContext): Response {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth.response;

  const deptId = parseUuid(ctx.params.departmentId ?? '');
  if (!deptId) {
    return errorResponse('invalid_request', ctx.requestId, {
      errors: [fieldError('departmentId', 'invalid', 'Use a valid UUID.')],
    });
  }

  const denied = requireOrgAdmin(auth.caller, ctx.requestId);
  if (denied) return denied;

  const dept = ctx.store.directory.findOrgDepartment(auth.caller.orgId, deptId);
  if (!dept) {
    return errorResponse('not_found', ctx.requestId);
  }

  if (ctx.store.directory.hasDepartmentChildren(auth.caller.orgId, dept.id)) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Remove or move child departments before deleting this department.',
    });
  }

  if (ctx.store.directory.countDepartmentEligibleMembers(ctx.store, auth.caller.orgId, dept.id) > 0) {
    return errorResponse('conflict', ctx.requestId, {
      message: 'Reassign or clear members before deleting this department.',
    });
  }

  ctx.store.directory.clearDepartmentFromMembers(auth.caller.orgId, dept.id);
  ctx.store.directory.departments.delete(dept.id);
  ctx.store.audit(auth.caller.orgId, 'department.deleted', 'department', dept.id);

  return noContentResponse(ctx.requestId);
}
