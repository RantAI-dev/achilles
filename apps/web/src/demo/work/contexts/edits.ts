import type { RequestContext } from '../../handlers/auth';
import { charLength, parseUuid, trimWhitespace } from '../../http';
import {
  type Res,
  type SchemaOf,
  type WorkRequestAuth,
  fail,
  invalidField,
  ok,
  openWork,
  parseUuidField,
  readObject,
  respond,
  sendFail,
  validateText,
} from './common';
import {
  isAdmin,
  isActiveInternalMember,
  isActiveMembership,
} from './access';
import { productCanArchive } from './archivable';
import { productView, projectView } from './views';
import {
  type PatchProductInput,
  type PatchProjectInput,
  validatePatchProductShape,
  validatePatchProjectShape,
} from './validate-edits';

function hasChanges(changes: object): boolean {
  return Object.keys(changes).length > 0;
}

function parseActiveMemberIds(
  auth: WorkRequestAuth,
  rawIds: string[],
  field: string
): Res<string[]> {
  const { caller, store } = auth;
  if (rawIds.length > 500) return invalidField(field);
  const ids: string[] = [];
  for (const raw of rawIds) {
    const parsed = parseUuid(raw);
    if (!parsed || ids.includes(parsed) || !isActiveMembership(store, caller.orgId, parsed)) {
      return invalidField(field);
    }
    ids.push(parsed);
  }
  return ok(ids);
}

function patchProduct(
  auth: WorkRequestAuth,
  id: string,
  input: PatchProductInput
): Res<SchemaOf<'WorkProduct'>> {
  const { caller, state, acl, store } = auth;
  const row = state.products.get(id);
  if (!row || !acl.product(id, false)) return fail('not_found');
  if (caller.role === 'guest') return fail('permission_denied');
  if (!acl.product(id, true)) return fail('permission_denied');
  if (row.version !== input.expectedVersion) return fail('conflict');

  const changes = input.changes;
  if (!hasChanges(changes)) return invalidField('/changes');

  let name: string | undefined;
  if (changes.name !== undefined) {
    if (changes.name === null) return invalidField('/changes/name');
    const parsed = validateText(changes.name, 120, '/changes/name');
    if (!parsed.ok) return parsed;
    name = parsed.value;
  }
  let vision: string | undefined;
  if (changes.vision !== undefined) {
    if (changes.vision === null) return invalidField('/changes/vision');
    vision = changes.vision;
  }
  let audience: string | undefined;
  if (changes.audience !== undefined) {
    if (changes.audience === null) return invalidField('/changes/audience');
    audience = changes.audience;
  }
  let visibility: string | undefined;
  if (changes.visibility !== undefined) {
    if (changes.visibility === null) return invalidField('/changes/visibility');
    if (!['company', 'private'].includes(changes.visibility)) {
      return invalidField('/changes/visibility');
    }
    visibility = changes.visibility;
  }
  let ownerId: string | undefined;
  if (changes.ownerId !== undefined) {
    if (changes.ownerId === null) return invalidField('/changes/ownerId');
    const parsed = parseUuidField(changes.ownerId, '/changes/ownerId');
    if (!parsed.ok) return parsed;
    if (!isActiveInternalMember(store, caller.orgId, parsed.value)) {
      return invalidField('/changes/ownerId');
    }
    ownerId = parsed.value;
  }
  let memberIds: string[] | undefined;
  if (changes.memberIds !== undefined) {
    if (changes.memberIds === null) return invalidField('/changes/memberIds');
    const parsed = parseActiveMemberIds(auth, changes.memberIds, '/changes/memberIds');
    if (!parsed.ok) return parsed;
    memberIds = [...parsed.value].sort();
  }
  let isArchivedChange: boolean | undefined;
  if (changes.isArchived !== undefined) {
    if (changes.isArchived === null) return invalidField('/changes/isArchived');
    isArchivedChange = changes.isArchived;
  }

  if (row.isArchived) {
    if (isArchivedChange !== false) return fail('conflict');
  } else if (isArchivedChange === true && !productCanArchive(state, id)) {
    return fail('conflict');
  }

  const nextName = name ?? row.name;
  const nextArchived = isArchivedChange ?? row.isArchived;
  if (!nextArchived) {
    const normalized = trimWhitespace(nextName).toLowerCase();
    for (const other of state.products.values()) {
      if (other.id === id || other.isArchived) continue;
      if (trimWhitespace(other.name).toLowerCase() === normalized) {
        return fail('conflict');
      }
    }
  }

  const changed: string[] = [];
  if (name !== undefined) changed.push('name');
  if (vision !== undefined) changed.push('vision');
  if (audience !== undefined) changed.push('audience');
  if (visibility !== undefined) changed.push('visibility');
  if (ownerId !== undefined) changed.push('ownerId');
  if (memberIds !== undefined) changed.push('memberIds');
  if (isArchivedChange !== undefined) changed.push('isArchived');

  const updated: SchemaOf<'WorkProduct'> = {
    ...row,
    name: name ?? row.name,
    vision: vision ?? row.vision,
    audience: audience ?? row.audience,
    visibility: visibility ?? row.visibility,
    ownerId: ownerId ?? row.ownerId,
    memberIds: memberIds ?? [...row.memberIds],
    isArchived: isArchivedChange ?? row.isArchived,
    version: row.version + 1,
  };
  state.products.set(id, updated);
  store.audit(caller.orgId, 'work.product_updated', 'product', id, { changed });
  return ok(productView(updated));
}

function patchProject(
  auth: WorkRequestAuth,
  id: string,
  input: PatchProjectInput
): Res<SchemaOf<'WorkProject'>> {
  const { caller, state, acl, store } = auth;
  const row = state.projects.get(id);
  if (!row || !acl.project(id, false)) return fail('not_found');
  if (caller.role === 'guest') return fail('permission_denied');
  if (!acl.project(id, true)) return fail('permission_denied');
  if (row.state !== 'active') return fail('conflict');
  if (row.version !== input.expectedVersion) return fail('conflict');

  const changes = input.changes;
  if (!hasChanges(changes)) return invalidField('/changes');

  let name: string | undefined;
  if (changes.name !== undefined) {
    if (changes.name === null) return invalidField('/changes/name');
    const parsed = validateText(changes.name, 120, '/changes/name');
    if (!parsed.ok) return parsed;
    name = parsed.value;
  }
  let description: string | undefined;
  if (changes.description !== undefined) {
    if (changes.description === null) return invalidField('/changes/description');
    description = changes.description;
  }
  let color: string | undefined;
  if (changes.color !== undefined) {
    if (changes.color === null) return invalidField('/changes/color');
    if (trimWhitespace(changes.color).length === 0 || charLength(changes.color) > 32) {
      return invalidField('/changes/color');
    }
    color = changes.color;
  }
  let visibility: string | undefined;
  if (changes.visibility !== undefined) {
    if (changes.visibility === null) return invalidField('/changes/visibility');
    if (!['company', 'team', 'private'].includes(changes.visibility)) {
      return invalidField('/changes/visibility');
    }
    visibility = changes.visibility;
  }
  let leadId: string | undefined;
  if (changes.leadId !== undefined) {
    if (changes.leadId === null) return invalidField('/changes/leadId');
    const parsed = parseUuidField(changes.leadId, '/changes/leadId');
    if (!parsed.ok) return parsed;
    if (!isActiveInternalMember(store, caller.orgId, parsed.value)) {
      return invalidField('/changes/leadId');
    }
    leadId = parsed.value;
  }

  let ownerTeamChange: { value: string | null } | undefined;
  if (changes.ownerTeamId !== undefined) {
    if (changes.ownerTeamId === null) {
      ownerTeamChange = { value: null };
    } else {
      const parsed = parseUuidField(changes.ownerTeamId, '/changes/ownerTeamId');
      if (!parsed.ok) return parsed;
      if (parsed.value !== row.ownerTeamId) {
        const team = store.teams.get(parsed.value);
        if (!team || team.orgId !== caller.orgId) return fail('not_found');
        if (team.leadId !== caller.userId && !isAdmin(caller)) {
          return fail('permission_denied');
        }
      }
      ownerTeamChange = { value: parsed.value };
    }
  }

  let memberIds: string[] | undefined;
  if (changes.memberIds !== undefined) {
    if (changes.memberIds === null) return invalidField('/changes/memberIds');
    const parsed = parseActiveMemberIds(auth, changes.memberIds, '/changes/memberIds');
    if (!parsed.ok) return parsed;
    memberIds = [...parsed.value].sort();
  }

  const changed: string[] = [];
  if (name !== undefined) changed.push('name');
  if (description !== undefined) changed.push('description');
  if (color !== undefined) changed.push('color');
  if (visibility !== undefined) changed.push('visibility');
  if (leadId !== undefined) changed.push('leadId');
  if (ownerTeamChange !== undefined) changed.push('ownerTeamId');
  if (memberIds !== undefined) changed.push('memberIds');

  const updated: SchemaOf<'WorkProject'> = {
    ...row,
    name: name ?? row.name,
    description: description ?? row.description,
    color: color ?? row.color,
    visibility: visibility ?? row.visibility,
    leadId: leadId ?? row.leadId,
    ownerTeamId: ownerTeamChange !== undefined ? ownerTeamChange.value : row.ownerTeamId,
    memberIds: memberIds ?? [...row.memberIds],
    version: row.version + 1,
  };
  state.projects.set(id, updated);
  store.audit(caller.orgId, 'work.project_updated', 'project', id, { changed });
  return ok(projectView(state, caller, updated));
}

export async function handlePatchProduct(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validatePatchProductShape(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const id = parseUuidField(ctx.params.productId ?? '', 'productId');
  if (!id.ok) return sendFail(ctx, id);
  return respond(ctx, patchProduct(auth, id.value, input.value));
}

export async function handlePatchProject(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validatePatchProjectShape(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const id = parseUuidField(ctx.params.projectId ?? '', 'projectId');
  if (!id.ok) return sendFail(ctx, id);
  return respond(ctx, patchProject(auth, id.value, input.value));
}
