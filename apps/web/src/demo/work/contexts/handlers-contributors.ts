import type { RequestContext } from '../../handlers/auth';
import {
  type PersistedContributor,
  type Res,
  type SchemaOf,
  type WorkRequestAuth,
  contributorMapKey,
  contextKey,
  fail,
  getExtras,
  invalidField,
  ok,
  openWork,
  parseExpectedVersionQuery,
  parsePageParams,
  pageBounds,
  parseUuidField,
  readIdempotencyKey,
  readObject,
  replayReceipt,
  respond,
  respondNoContent,
  saveReceipt,
  sendFail,
  uuidv7,
  validateExpectedVersion,
  validateText,
} from './common';
import {
  canManageContext,
  checkContextAccess,
  isActiveInternalMember,
} from './access';
import {
  validateCreateContributor,
  validateUpdateContributor,
} from './validate';

type Kind = 'project' | 'product';

function kindSegment(kind: Kind): string {
  return kind === 'project' ? 'projects' : 'products';
}

function activeContributor(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  userId: string
): PersistedContributor | undefined {
  return getExtras(auth.state).contributors.get(
    contributorMapKey(kind, contextId, userId)
  );
}

function contributorRow(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  row: PersistedContributor
): SchemaOf<'ContributorRow'> {
  const user = auth.store.users.get(row.userId);
  return {
    id: row.id,
    userId: row.userId,
    displayName: user?.displayName ?? '',
    roleLabel: row.roleLabel,
    version: row.version,
    canManageParticipation: canManageContext(
      auth.state,
      auth.store,
      auth.caller,
      auth.acl,
      kind,
      contextId
    ),
  };
}

function listContributors(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  query: { limit?: number; cursor?: string }
): Res<{ data: SchemaOf<'ContributorRow'>[]; nextCursor: string | null }> {
  const { caller, state, acl, store } = auth;
  const bounds = pageBounds(query);
  if (!bounds.ok) return bounds;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, false);
  if (!access.ok) return access;
  const key = contextKey(kind, contextId);
  const rows = [...getExtras(state).contributors.values()]
    .filter((row) => `${row.kind}:${row.contextId}` === key)
    .filter((row) => row.id > bounds.value.cursor)
    .filter((row) => isActiveInternalMember(store, caller.orgId, row.userId))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const hasMore = rows.length > bounds.value.limit;
  const selected = rows.slice(0, bounds.value.limit);
  const data = selected.map((row) => contributorRow(auth, kind, contextId, row));
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1].id : null;
  return ok({ data, nextCursor });
}

function addContributor(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  key: string,
  input: SchemaOf<'CreateContributor'>
): Res<SchemaOf<'ContributorRow'>> {
  const { caller, state, acl, store } = auth;
  const route = `/${kindSegment(kind)}/${contextId}/contributors`;
  const replay = replayReceipt<SchemaOf<'ContributorRow'>>(
    state,
    caller.userId,
    route,
    key,
    input
  );
  if (replay.status === 'conflict') return fail('conflict');
  if (replay.status === 'match') {
    const access = checkContextAccess(state, store, caller, acl, kind, contextId, false);
    if (!access.ok) return access;
    return ok(replay.value);
  }

  const access = checkContextAccess(state, store, caller, acl, kind, contextId, true);
  if (!access.ok) return access;
  const userId = parseUuidField(input.userId, '/userId');
  if (!userId.ok) return userId;
  const roleLabel = validateText(input.roleLabel, 60, '/roleLabel');
  if (!roleLabel.ok) return roleLabel;
  if (!isActiveInternalMember(store, caller.orgId, userId.value)) {
    return invalidField('/userId');
  }
  const mapKey = contributorMapKey(kind, contextId, userId.value);
  if (getExtras(state).contributors.has(mapKey)) return fail('conflict');

  const row: PersistedContributor = {
    id: uuidv7(),
    kind,
    contextId,
    userId: userId.value,
    roleLabel: roleLabel.value,
    version: 1,
  };
  getExtras(state).contributors.set(mapKey, row);
  store.audit(caller.orgId, 'work.contributor_added', 'work_contributor', row.id, {
    contextType: kind,
    contextId,
    userId: userId.value,
    version: 1,
  });
  const result = contributorRow(auth, kind, contextId, row);
  saveReceipt(state, caller.userId, route, key, input, result);
  return ok(result);
}

function updateContributor(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  userIdRaw: string,
  input: SchemaOf<'UpdateContributor'>
): Res<SchemaOf<'ContributorRow'>> {
  const { caller, state, acl, store } = auth;
  const expectedVersion = validateExpectedVersion(input.expectedVersion, '/expectedVersion');
  if (!expectedVersion.ok) return expectedVersion;
  const roleLabel = validateText(input.roleLabel, 60, '/roleLabel');
  if (!roleLabel.ok) return roleLabel;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, true);
  if (!access.ok) return access;
  const userId = parseUuidField(userIdRaw, 'userId');
  if (!userId.ok) return userId;
  const row = activeContributor(auth, kind, contextId, userId.value);
  if (!row) return fail('not_found');
  if (row.version !== expectedVersion.value) return fail('conflict');
  if (!isActiveInternalMember(store, caller.orgId, userId.value)) {
    return invalidField('userId');
  }
  const updated: PersistedContributor = {
    ...row,
    roleLabel: roleLabel.value,
    version: row.version + 1,
  };
  getExtras(state).contributors.set(
    contributorMapKey(kind, contextId, userId.value),
    updated
  );
  store.audit(
    caller.orgId,
    'work.contributor_updated',
    'work_contributor',
    updated.id,
    {
      contextType: kind,
      contextId,
      userId: userId.value,
      version: updated.version,
    }
  );
  return ok(contributorRow(auth, kind, contextId, updated));
}

function removeContributor(
  auth: WorkRequestAuth,
  kind: Kind,
  contextId: string,
  userIdRaw: string,
  expectedRaw: number | undefined
): Res<void> {
  const { caller, state, acl, store } = auth;
  const expectedVersion = validateExpectedVersion(expectedRaw, 'expectedVersion');
  if (!expectedVersion.ok) return expectedVersion;
  const access = checkContextAccess(state, store, caller, acl, kind, contextId, true);
  if (!access.ok) return access;
  const userId = parseUuidField(userIdRaw, 'userId');
  if (!userId.ok) return userId;
  const row = activeContributor(auth, kind, contextId, userId.value);
  if (!row) return fail('not_found');
  if (row.version !== expectedVersion.value) return fail('conflict');
  getExtras(state).contributors.delete(
    contributorMapKey(kind, contextId, userId.value)
  );
  store.audit(
    caller.orgId,
    'work.contributor_removed',
    'work_contributor',
    row.id,
    {
      contextType: kind,
      contextId,
      userId: userId.value,
      version: row.version + 1,
    }
  );
  return ok(undefined);
}

function contextPathId(ctx: RequestContext, kind: Kind): Res<string> {
  const name = kind === 'project' ? 'projectId' : 'productId';
  return parseUuidField(ctx.params[name] ?? '', name);
}

async function handleListContextContributors(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const query = parsePageParams(ctx, 'page');
  if (!query.ok) return sendFail(ctx, query);
  return respond(ctx, listContributors(auth, kind, contextId.value, query.value));
}

async function handleAddContextContributor(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateCreateContributor(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const key = readIdempotencyKey(ctx);
  if (!key.ok) return sendFail(ctx, key);
  return respond(
    ctx,
    addContributor(auth, kind, contextId.value, key.value, input.value),
    201
  );
}

async function handleUpdateContextContributor(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateUpdateContributor(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const userId = parseUuidField(ctx.params.userId ?? '', 'userId');
  if (!userId.ok) return sendFail(ctx, userId);
  return respond(
    ctx,
    updateContributor(auth, kind, contextId.value, userId.value, input.value)
  );
}

async function handleRemoveContextContributor(
  ctx: RequestContext,
  kind: Kind
): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const contextId = contextPathId(ctx, kind);
  if (!contextId.ok) return sendFail(ctx, contextId);
  const userId = parseUuidField(ctx.params.userId ?? '', 'userId');
  if (!userId.ok) return sendFail(ctx, userId);
  const expected = parseExpectedVersionQuery(ctx);
  if (!expected.ok) return sendFail(ctx, expected);
  return respondNoContent(
    ctx,
    removeContributor(auth, kind, contextId.value, userId.value, expected.value)
  );
}

export function handleListProjectContributors(ctx: RequestContext): Promise<Response> {
  return handleListContextContributors(ctx, 'project');
}
export function handleAddProjectContributor(ctx: RequestContext): Promise<Response> {
  return handleAddContextContributor(ctx, 'project');
}
export function handleUpdateProjectContributor(ctx: RequestContext): Promise<Response> {
  return handleUpdateContextContributor(ctx, 'project');
}
export function handleRemoveProjectContributor(ctx: RequestContext): Promise<Response> {
  return handleRemoveContextContributor(ctx, 'project');
}
export function handleListProductContributors(ctx: RequestContext): Promise<Response> {
  return handleListContextContributors(ctx, 'product');
}
export function handleAddProductContributor(ctx: RequestContext): Promise<Response> {
  return handleAddContextContributor(ctx, 'product');
}
export function handleUpdateProductContributor(ctx: RequestContext): Promise<Response> {
  return handleUpdateContextContributor(ctx, 'product');
}
export function handleRemoveProductContributor(ctx: RequestContext): Promise<Response> {
  return handleRemoveContextContributor(ctx, 'product');
}
