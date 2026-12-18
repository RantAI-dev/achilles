import type { RequestContext } from '../../handlers/auth';
import { parseUuid } from '../../http';
import type { WorkState } from '../state';
import {
  type Res,
  type SchemaOf,
  type WorkRequestAuth,
  fail,
  invalidField,
  ok,
  openWork,
  pageBounds,
  parsePageParams,
  parseUuidField,
  readObject,
  respond,
  sendFail,
  uuidv7,
} from './common';
import { checkContextAccess } from './access';
import { validateReplaceProjectLinks } from './validate';
import { projectView } from './views';

const MAX_LINKS = 500;
const MAX_LINK_ITEMS = 1000;

const linkIdsByState = new WeakMap<WorkState, Map<string, Map<string, string>>>();

function projectLinkIds(state: WorkState): Map<string, Map<string, string>> {
  let map = linkIdsByState.get(state);
  if (!map) {
    map = new Map();
    linkIdsByState.set(state, map);
  }
  return map;
}

function ensureLinkId(state: WorkState, projectId: string, productId: string): string {
  const byProject = projectLinkIds(state);
  let byProduct = byProject.get(projectId);
  if (!byProduct) {
    byProduct = new Map();
    byProject.set(projectId, byProduct);
  }
  let id = byProduct.get(productId);
  if (!id) {
    id = uuidv7();
    byProduct.set(productId, id);
  }
  return id;
}

function resetLinkIds(state: WorkState, projectId: string, productIds: string[]): void {
  const byProduct = new Map<string, string>();
  for (const productId of productIds) byProduct.set(productId, uuidv7());
  projectLinkIds(state).set(projectId, byProduct);
}

function listProductLinks(
  auth: WorkRequestAuth,
  projectId: string,
  query: { limit?: number; cursor?: string }
): Res<{ data: SchemaOf<'ProjectProductLinkView'>[]; nextCursor: string | null }> {
  const { state, acl } = auth;
  const bounds = pageBounds(query);
  if (!bounds.ok) return bounds;
  const project = state.projects.get(projectId);
  if (!project || !acl.project(projectId, false)) return fail('not_found');

  const views: SchemaOf<'ProjectProductLinkView'>[] = [];
  for (const link of state.projectLinks.get(projectId) ?? []) {
    if (!state.products.has(link.productId) || !acl.product(link.productId, false)) {
      continue;
    }
    const itemIds = link.itemIds
      .filter((itemId) => {
        const item = state.items.get(itemId);
        return item !== undefined && item.projectId === projectId && acl.item(itemId);
      })
      .sort();
    views.push({
      id: ensureLinkId(state, projectId, link.productId),
      productId: link.productId,
      mode: link.mode,
      itemIds,
    });
  }
  views.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rows = views.filter((view) => view.id > bounds.value.cursor);
  const hasMore = rows.length > bounds.value.limit;
  const data = rows.slice(0, bounds.value.limit);
  const nextCursor = hasMore && data.length > 0 ? data[data.length - 1]!.id : null;
  return ok({ data, nextCursor });
}

function replaceProjectLinks(
  auth: WorkRequestAuth,
  projectId: string,
  body: SchemaOf<'ReplaceProjectLinks'>
): Res<SchemaOf<'WorkProject'>> {
  const { caller, state, acl, store } = auth;
  const access = checkContextAccess(
    state,
    store,
    caller,
    acl,
    'project',
    projectId,
    true
  );
  if (!access.ok) return access;
  const project = state.projects.get(projectId);
  if (!project) return fail('not_found');
  if (project.version !== body.expectedVersion) return fail('conflict');

  // Replacing links must never erase a link the caller cannot read or manage.
  for (const old of state.projectLinks.get(projectId) ?? []) {
    const oldAccess = checkContextAccess(
      state,
      store,
      caller,
      acl,
      'product',
      old.productId,
      true
    );
    if (!oldAccess.ok) return oldAccess;
  }
  if (body.links.length > MAX_LINKS) return invalidField('/links');

  const normalized: SchemaOf<'ProjectProductLink'>[] = [];
  const seenProducts = new Set<string>();
  for (let index = 0; index < body.links.length; index += 1) {
    const link = body.links[index];
    if (!link) continue;
    const productId = parseUuidField(link.productId, `/links/${index}/productId`);
    if (!productId.ok) return productId;
    if (seenProducts.has(productId.value)) {
      return invalidField(`/links/${index}/productId`);
    }
    seenProducts.add(productId.value);
    const productAccess = checkContextAccess(
      state,
      store,
      caller,
      acl,
      'product',
      productId.value,
      true
    );
    if (!productAccess.ok) return productAccess;
    if (!['all', 'selected'].includes(link.mode)) {
      return invalidField(`/links/${index}/mode`);
    }
    if (link.itemIds.length > MAX_LINK_ITEMS) {
      return invalidField(`/links/${index}/itemIds`);
    }
    const itemIds: string[] = [];
    for (let itemIndex = 0; itemIndex < link.itemIds.length; itemIndex += 1) {
      const pointer = `/links/${index}/itemIds/${itemIndex}`;
      const rawItem = link.itemIds[itemIndex];
      if (rawItem === undefined) return invalidField(pointer);
      const itemId = parseUuid(rawItem);
      if (!itemId || itemIds.includes(itemId)) return invalidField(pointer);
      itemIds.push(itemId);
    }
    if (
      (link.mode === 'all' && itemIds.length > 0) ||
      (link.mode === 'selected' && itemIds.length === 0)
    ) {
      return invalidField(`/links/${index}/itemIds`);
    }
    for (const itemId of itemIds) {
      const item = state.items.get(itemId);
      if (!item || !acl.item(itemId)) return fail('not_found');
      if (item.projectId !== projectId) return fail('conflict');
    }
    normalized.push({ productId: productId.value, mode: link.mode, itemIds });
  }

  const updated: SchemaOf<'WorkProject'> = {
    ...project,
    version: project.version + 1,
  };
  state.projects.set(projectId, updated);
  state.projectLinks.set(projectId, normalized);
  resetLinkIds(
    state,
    projectId,
    normalized.map((link) => link.productId)
  );
  store.audit(caller.orgId, 'work.project_products_changed', 'project', projectId, {});
  return ok(projectView(state, caller, updated));
}

export async function handleListProductLinks(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const projectId = parseUuidField(ctx.params.projectId ?? '', 'projectId');
  if (!projectId.ok) return sendFail(ctx, projectId);
  const query = parsePageParams(ctx, 'pagination');
  if (!query.ok) return sendFail(ctx, query);
  return respond(ctx, listProductLinks(auth, projectId.value, query.value));
}

export async function handleReplaceProductLinks(ctx: RequestContext): Promise<Response> {
  const auth = openWork(ctx);
  if (!auth.ok) return auth.response;
  const raw = await readObject(ctx);
  if (!raw.ok) return sendFail(ctx, raw);
  const input = validateReplaceProjectLinks(raw.value);
  if (!input.ok) return sendFail(ctx, input);
  const projectId = parseUuidField(ctx.params.projectId ?? '', 'projectId');
  if (!projectId.ok) return sendFail(ctx, projectId);
  return respond(ctx, replaceProjectLinks(auth, projectId.value, input.value));
}
