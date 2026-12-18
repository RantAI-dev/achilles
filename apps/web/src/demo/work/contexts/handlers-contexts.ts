import {
  jsonResponse,
  parseUuid,
  trimWhitespace,
  charLength,
} from '../../http';
import type { RequestContext } from '../../handlers/auth';
import {
  type Res,
  type SchemaOf,
  type WorkRequestAuth,
  fail,
  invalidField,
  ok,
  openWork,
  parsePageParams,
  pageBounds,
  parseUuidField,
  readIdempotencyKey,
  readObject,
  replayReceipt,
  respond,
  saveReceipt,
  sendFail,
  uuidv7,
} from './common';
import {
  isAdmin,
  isActiveInternalMember,
  isActiveMembership,
} from './access';
import {
  validateNewProduct,
  validateNewProject,
  validateReplaceProjectLinks,
} from './validate';

function projectView(row: SchemaOf<'WorkProject'>): SchemaOf<'WorkProject'> {
  return { ...row, memberIds: [...row.memberIds].sort() };
}

function productView(row: SchemaOf<'WorkProduct'>): SchemaOf<'WorkProduct'> {
  return { ...row, memberIds: [...row.memberIds].sort() };
}

function checkMembers(
  auth: WorkRequestAuth,
  rawLeadId: string,
  rawMemberIds: string[]
): Res<{ ownerId: string; memberIds: string[] }> {
  const { caller, store } = auth;
  if (caller.role === 'guest') return fail('permission_denied');
  const lead = parseUuidField(rawLeadId, '/ownerId');
  if (!lead.ok) return lead;
  if (lead.value !== caller.userId && !isAdmin(caller)) {
    return fail('permission_denied');
  }
  if (!isActiveInternalMember(store, caller.orgId, lead.value)) {
    return invalidField('/ownerId');
  }
  if (rawMemberIds.length > 500) return invalidField('/memberIds');
  const ids: string[] = [];
  for (const raw of rawMemberIds) {
    const parsed = parseUuid(raw);
    if (!parsed) return invalidField('/memberIds');
    if (ids.includes(parsed) || !isActiveMembership(store, caller.orgId, parsed)) {
      return invalidField('/memberIds');
    }
    ids.push(parsed);
  }
  if (!ids.includes(caller.userId)) ids.push(caller.userId);
  ids.sort();
  return ok({ ownerId: lead.value, memberIds: ids });
}

function validDateOnly(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const date = new Date(`${raw}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === raw;
}

function createProject(
  auth: WorkRequestAuth,
  key: string,
  input: SchemaOf<'NewProject'>
): Res<SchemaOf<'WorkProject'>> {
  const { caller, state, acl, store } = auth;
  const replay = replayReceipt<SchemaOf<'WorkProject'>>(
    state,
    caller.userId,
    '/projects',
    key,
    input
  );
  if (replay.status === 'conflict') return fail('conflict');
  if (replay.status === 'match') {
    const saved = replay.value;
    const row = state.projects.get(saved.id);
    if (!row || !acl.project(row.id, false)) return fail('not_found');
    return ok(projectView(row));
  }

  const members = checkMembers(auth, input.leadId, input.memberIds);
  if (!members.ok) return members;
  if (!['company', 'private', 'team'].includes(input.visibility)) {
    return invalidField('/visibility');
  }
  let ownerTeamId: string | null = null;
  if (input.ownerTeamId !== null && input.ownerTeamId !== undefined) {
    const parsedTeam = parseUuidField(input.ownerTeamId, '/ownerTeamId');
    if (!parsedTeam.ok) return parsedTeam;
    ownerTeamId = parsedTeam.value;
    const team = store.teams.get(ownerTeamId);
    if (!team || team.orgId !== caller.orgId) return fail('not_found');
    if (team.leadId !== caller.userId && !isAdmin(caller)) {
      return fail('permission_denied');
    }
  }
  const targetOn = input.targetOn ?? null;
  if (targetOn !== null && !validDateOnly(targetOn)) {
    return invalidField('/targetOn');
  }

  const normalizedKey = trimWhitespace(input.key).toUpperCase();
  if (
    !/^[A-Z][A-Z0-9]{1,11}$/.test(normalizedKey) ||
    normalizedKey === 'WRK' ||
    normalizedKey === 'TRI'
  ) {
    return invalidField('/key');
  }
  for (const row of state.projects.values()) {
    if (row.key === normalizedKey) return fail('conflict');
  }
  const name = trimWhitespace(input.name);
  if (name.length === 0 || charLength(name) > 120) {
    return invalidField('/name');
  }

  const id = uuidv7();
  const row: SchemaOf<'WorkProject'> = {
    id,
    key: normalizedKey,
    name,
    description: input.description,
    color: input.color,
    visibility: input.visibility,
    leadId: members.value.ownerId,
    ownerTeamId,
    memberIds: members.value.memberIds,
    state: 'active',
    version: 1,
    targetOn,
    baselineTargetOn: targetOn,
  };
  state.projects.set(id, row);
  store.audit(caller.orgId, 'work.project_created', 'project', id, {});
  const result = projectView(row);
  saveReceipt(state, caller.userId, '/projects', key, input, result);
  return ok(result);
}

function createProduct(
  auth: WorkRequestAuth,
  key: string,
  input: SchemaOf<'NewProduct'>
): Res<SchemaOf<'WorkProduct'>> {
  const { caller, state, acl, store } = auth;
  const replay = replayReceipt<SchemaOf<'WorkProduct'>>(
    state,
    caller.userId,
    '/products',
    key,
    input
  );
  if (replay.status === 'conflict') return fail('conflict');
  if (replay.status === 'match') {
    const saved = replay.value;
    const row = state.products.get(saved.id);
    if (!row || !acl.product(row.id, false)) return fail('not_found');
    return ok(productView(row));
  }

  const members = checkMembers(auth, input.ownerId, input.memberIds);
  if (!members.ok) return members;
  if (!['company', 'private'].includes(input.visibility)) {
    return invalidField('/visibility');
  }
  const name = trimWhitespace(input.name);
  if (name.length === 0 || charLength(name) > 120) {
    return invalidField('/name');
  }
  const lowerName = name.toLowerCase();
  for (const row of state.products.values()) {
    if (!row.isArchived && row.name.toLowerCase() === lowerName) {
      return fail('conflict');
    }
  }
  const id = uuidv7();
  const row: SchemaOf<'WorkProduct'> = {
    id,
    name,
    visibility: input.visibility,
    ownerId: members.value.ownerId,
    memberIds: members.value.memberIds,
    vision: input.vision,
    audience: input.audience,
    version: 1,
    isArchived: false,
  };
  state.products.set(id, row);
  store.audit(caller.orgId, 'work.product_created', 'product', id, {});
  const result = productView(row);
  saveReceipt(state, caller.userId, '/products', key, input, result);
  return ok(result);
}

export async function handleListProjects(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const parsed = parsePageParams(ctx, 'pagination');
  if (!parsed.ok) return sendFail(ctx, parsed);
  const bounds = pageBounds(parsed.value);
  if (!bounds.ok) return sendFail(ctx, bounds);
  const rows = [...auth.state.projects.values()]
    .filter((row) => auth.acl.project(row.id, false) && row.id > bounds.value.cursor)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const hasMore = rows.length > bounds.value.limit;
  const data = rows.slice(0, bounds.value.limit).map(projectView);
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id : null;
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export async function handleCreateProject(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateNewProject(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const key = readIdempotencyKey(ctx);
  if (!key.ok) return sendFail(ctx, key);
  return respond(ctx, createProject(auth, key.value, input.value), 201);
}

export async function handleGetProject(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const id = parseUuidField(ctx.params.projectId ?? '', 'projectId');
  if (!id.ok) return sendFail(ctx, id);
  const row = auth.state.projects.get(id.value);
  if (!row || !auth.acl.project(id.value, false)) return respond(ctx, fail('not_found'));
  return jsonResponse(projectView(row), 200, ctx.requestId);
}

export async function handleReplaceProductLinks(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateReplaceProjectLinks(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const id = parseUuidField(ctx.params.projectId ?? '', 'projectId');
  if (!id.ok) return sendFail(ctx, id);
  const body = input.value;
  const { caller, state, store } = auth;
  const projectId = id.value;
  const projectAccess = checkProjectManage(auth, projectId);
  if (!projectAccess.ok) return sendFail(ctx, projectAccess);

  const previous = state.projectLinks.get(projectId) ?? [];
  for (const old of previous) {
    const productAccess = checkProductManage(auth, old.productId);
    if (!productAccess.ok) return sendFail(ctx, productAccess);
  }
  const project = state.projects.get(projectId)!;
  if (project.version !== body.expectedVersion) {
    return respond(ctx, fail('conflict'));
  }

  const normalizedLinks: SchemaOf<'ProjectProductLink'>[] = [];
  const seenProducts = new Set<string>();
  for (const link of body.links) {
    const productId = parseUuidField(link.productId, '/links/productId');
    if (!productId.ok) return sendFail(ctx, productId);
    const productAccess = checkProductManage(auth, productId.value);
    if (!productAccess.ok) return sendFail(ctx, productAccess);
    if (
      !['all', 'selected'].includes(link.mode) ||
      (link.mode === 'all' && link.itemIds.length > 0)
    ) {
      return sendFail(ctx, invalidField('/links/mode'));
    }
    if (seenProducts.has(productId.value)) return respond(ctx, fail('conflict'));
    seenProducts.add(productId.value);
    const seenItems = new Set<string>();
    const itemIds: string[] = [];
    for (const rawItem of link.itemIds) {
      const itemId = parseUuid(rawItem);
      if (!itemId) return sendFail(ctx, invalidField('/links/itemIds'));
      const item = state.items.get(itemId);
      if (!item || item.projectId !== projectId || seenItems.has(itemId)) {
        return respond(ctx, fail('conflict'));
      }
      seenItems.add(itemId);
      itemIds.push(itemId);
    }
    normalizedLinks.push({ productId: productId.value, mode: link.mode, itemIds });
  }

  const updated: SchemaOf<'WorkProject'> = {
    ...project,
    version: project.version + 1,
  };
  state.projects.set(projectId, updated);
  state.projectLinks.set(projectId, normalizedLinks);
  store.audit(caller.orgId, 'work.project_products_changed', 'project', projectId, {});
  return jsonResponse(projectView(updated), 200, ctx.requestId);
}

function checkProjectManage(auth: WorkRequestAuth, id: string): Res<void> {
  const { caller, state, acl } = auth;
  const row = state.projects.get(id);
  if (!row || !acl.project(id, false)) return fail('not_found');
  if (caller.role === 'guest') return fail('permission_denied');
  if (!acl.project(id, true)) return fail('permission_denied');
  if (row.state !== 'active') return fail('conflict');
  return ok(undefined);
}

function checkProductManage(auth: WorkRequestAuth, id: string): Res<void> {
  const { caller, state, acl } = auth;
  const row = state.products.get(id);
  if (!row || !acl.product(id, false)) return fail('not_found');
  if (caller.role === 'guest') return fail('permission_denied');
  if (!acl.product(id, true)) return fail('permission_denied');
  if (row.isArchived) return fail('conflict');
  return ok(undefined);
}

export async function handleListProducts(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const parsed = parsePageParams(ctx, 'pagination');
  if (!parsed.ok) return sendFail(ctx, parsed);
  const bounds = pageBounds(parsed.value);
  if (!bounds.ok) return sendFail(ctx, bounds);
  const rows = [...auth.state.products.values()]
    .filter((row) => auth.acl.product(row.id, false) && row.id > bounds.value.cursor)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const hasMore = rows.length > bounds.value.limit;
  const data = rows.slice(0, bounds.value.limit).map(productView);
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id : null;
  return jsonResponse({ data, nextCursor }, 200, ctx.requestId);
}

export async function handleCreateProduct(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateNewProduct(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const key = readIdempotencyKey(ctx);
  if (!key.ok) return sendFail(ctx, key);
  return respond(ctx, createProduct(auth, key.value, input.value), 201);
}

export async function handleGetProduct(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const id = parseUuidField(ctx.params.productId ?? '', 'productId');
  if (!id.ok) return sendFail(ctx, id);
  const row = auth.state.products.get(id.value);
  if (!row || !auth.acl.product(id.value, false)) return respond(ctx, fail('not_found'));
  return jsonResponse(productView(row), 200, ctx.requestId);
}
