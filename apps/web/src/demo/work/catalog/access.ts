import { errorResponse } from '../../http';
import type { RequestContext } from '../../handlers/auth';
import { workContext, type WorkItem, type WorkState } from '../state';
import type { Schema } from './model';

export type WorkCtx = Extract<ReturnType<typeof workContext>, { ok: true }>;
export type Access<T> = { ok: true; value: T } | { ok: false; response: Response };

export function conflictResponse(ctx: RequestContext): Response {
  return errorResponse('conflict', ctx.requestId);
}

export function deniedResponse(ctx: RequestContext): Response {
  return errorResponse('permission_denied', ctx.requestId);
}

export function notFoundResponse(ctx: RequestContext): Response {
  return errorResponse('not_found', ctx.requestId);
}

export function visibleProduct(wc: WorkCtx, productId: string): Schema['WorkProduct'] | undefined {
  const product = wc.state.products.get(productId);
  return product && wc.acl.product(productId, false) ? product : undefined;
}

export function readProduct(wc: WorkCtx, ctx: RequestContext, productId: string): Access<Schema['WorkProduct']> {
  const product = visibleProduct(wc, productId);
  if (!product) return { ok: false, response: notFoundResponse(ctx) };
  return { ok: true, value: product };
}

/** Server `access::product(manage = true)`: readable, internal and product owner/admin, not archived. */
export function manageProduct(wc: WorkCtx, ctx: RequestContext, productId: string): Access<Schema['WorkProduct']> {
  const product = wc.state.products.get(productId);
  if (!product || !wc.acl.product(productId, false)) return { ok: false, response: notFoundResponse(ctx) };
  if (wc.acl.guest || (!wc.acl.admin && product.ownerId !== wc.caller.userId)) {
    return { ok: false, response: deniedResponse(ctx) };
  }
  if (product.isArchived) return { ok: false, response: conflictResponse(ctx) };
  return { ok: true, value: product };
}

/** Server `require_product_contribute`: readable, internal, product not archived. */
export function contributeProduct(
  wc: WorkCtx,
  ctx: RequestContext,
  productId: string,
): Access<Schema['WorkProduct']> {
  const product = wc.state.products.get(productId);
  if (!product || !wc.acl.product(productId, false)) return { ok: false, response: notFoundResponse(ctx) };
  if (wc.acl.guest) return { ok: false, response: deniedResponse(ctx) };
  if (product.isArchived) return { ok: false, response: conflictResponse(ctx) };
  return { ok: true, value: product };
}

export function visibleProject(wc: WorkCtx, projectId: string): Schema['WorkProject'] | undefined {
  const project = wc.state.projects.get(projectId);
  return project && wc.acl.project(projectId, false) ? project : undefined;
}

export function readProject(wc: WorkCtx, ctx: RequestContext, projectId: string): Access<Schema['WorkProject']> {
  const project = visibleProject(wc, projectId);
  if (!project) return { ok: false, response: notFoundResponse(ctx) };
  return { ok: true, value: project };
}

/** Server metric-create project rule: visible, manager (lead/admin/non-private team lead), not archived. */
export function projectForMetric(
  wc: WorkCtx,
  ctx: RequestContext,
  projectId: string,
): Access<Schema['WorkProject']> {
  const project = wc.state.projects.get(projectId);
  if (!project || !wc.acl.project(projectId, false)) return { ok: false, response: notFoundResponse(ctx) };
  const manager =
    !wc.acl.guest &&
    (wc.acl.admin ||
      project.leadId === wc.caller.userId ||
      (project.visibility !== 'private' && wc.acl.leads(project.ownerTeamId)));
  if (!manager) return { ok: false, response: deniedResponse(ctx) };
  if (project.state === 'archived') return { ok: false, response: conflictResponse(ctx) };
  return { ok: true, value: project };
}

/** Server `PROJECT_READ` for an active org member, used when validating an assignee. */
export function userCanReadProject(
  wc: WorkCtx,
  ctx: RequestContext,
  userId: string,
  projectId: string,
): boolean {
  const project = wc.state.projects.get(projectId);
  if (!project) return false;
  const user = ctx.store.users.get(userId);
  const membership = ctx.store.findMembership(wc.caller.orgId, userId);
  if (
    !user ||
    user.status !== 'active' ||
    !membership ||
    membership.deactivatedAt !== null
  ) {
    return false;
  }
  const orgId = wc.caller.orgId;
  const admin = membership.role === 'owner' || membership.role === 'admin';
  const guest = membership.role === 'guest';
  const directMember = project.memberIds.includes(userId) || project.leadId === userId;
  if (project.visibility !== 'company' && directMember) return true;
  if (project.visibility === 'company' && !guest) return true;
  if (project.visibility === 'team') {
    if (admin) return true;
    const team = project.ownerTeamId ? ctx.store.teams.get(project.ownerTeamId) : undefined;
    if (team && team.orgId === orgId) {
      if (team.leadId === userId) return true;
      if (
        ctx.store.teamMembers.some(
          (row) => row.orgId === orgId && row.teamId === team.id && row.userId === userId,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export function visibleItem(wc: WorkCtx, itemId: string): WorkItem | undefined {
  const item = wc.state.items.get(itemId);
  return item && wc.acl.item(itemId) ? item : undefined;
}

export function readItem(wc: WorkCtx, ctx: RequestContext, itemId: string): Access<WorkItem> {
  const item = visibleItem(wc, itemId);
  if (!item) return { ok: false, response: notFoundResponse(ctx) };
  return { ok: true, value: item };
}

export function editableItem(wc: WorkCtx, ctx: RequestContext, item: WorkItem): Access<WorkItem> {
  if (!wc.acl.item(item.id)) return { ok: false, response: notFoundResponse(ctx) };
  if (wc.acl.guest && item.assigneeId !== wc.caller.userId) {
    return { ok: false, response: deniedResponse(ctx) };
  }
  const state = item.projectId ? (wc.state.projects.get(item.projectId)?.state ?? 'active') : 'active';
  if (state !== 'active') return { ok: false, response: conflictResponse(ctx) };
  return { ok: true, value: item };
}

export interface FeatureAccess {
  feature: Schema['FeatureDetail'];
  product: Schema['WorkProduct'];
  isProductManager: boolean;
}

export function readFeature(
  wc: WorkCtx,
  ctx: RequestContext,
  featureId: string,
): Access<FeatureAccess> {
  const feature = wc.state.features.get(featureId);
  if (!feature) return { ok: false, response: notFoundResponse(ctx) };
  const product = visibleProduct(wc, feature.productId);
  if (!product) return { ok: false, response: notFoundResponse(ctx) };
  return {
    ok: true,
    value: {
      feature,
      product,
      isProductManager: wc.acl.admin || product.ownerId === wc.caller.userId,
    },
  };
}

export function editFeature(
  wc: WorkCtx,
  ctx: RequestContext,
  featureId: string,
): Access<FeatureAccess> {
  const access = readFeature(wc, ctx, featureId);
  if (!access.ok) return access;
  const { feature, product, isProductManager } = access.value;
  if (wc.acl.guest || (!isProductManager && feature.ownerId !== wc.caller.userId)) {
    return { ok: false, response: deniedResponse(ctx) };
  }
  if (product.isArchived) return { ok: false, response: conflictResponse(ctx) };
  return access;
}

export function isActiveInternal(wc: WorkCtx, ctx: RequestContext, userId: string): boolean {
  const user = ctx.store.users.get(userId);
  const membership = ctx.store.findMembership(wc.caller.orgId, userId);
  return (
    user !== undefined &&
    user.status === 'active' &&
    membership !== undefined &&
    membership.deactivatedAt === null &&
    membership.role !== 'guest'
  );
}

export function itemContributesToProduct(state: WorkState, itemId: string, productId: string): boolean {
  const item = state.items.get(itemId);
  if (!item) return false;
  if (item.productIds.includes(productId)) return true;
  for (const featureId of item.featureIds) {
    if (state.features.get(featureId)?.productId === productId) return true;
  }
  if (item.projectId) {
    const links = state.projectLinks.get(item.projectId) ?? [];
    if (
      links.some(
        (link) =>
          link.productId === productId &&
          (link.mode === 'all' || (link.mode === 'selected' && link.itemIds.includes(itemId))),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function projectLinksProduct(state: WorkState, projectId: string, productId: string): boolean {
  return (state.projectLinks.get(projectId) ?? []).some((link) => link.productId === productId);
}

export function releaseSnapshotHasItem(state: WorkState, productId: string, itemId: string): boolean {
  for (const release of state.releases.values()) {
    if (release.productId !== productId || !release.snapshot) continue;
    if (release.snapshot.items.some((item) => item.itemId === itemId)) return true;
  }
  return false;
}
