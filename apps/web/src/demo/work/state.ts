import type { components } from '../../api/schema.gen';
import type { CallerContext, RequestContext } from '../handlers/auth';
import { resolveCaller } from '../handlers/auth';
import { randomUuid } from '../../lib/randomUuid';

export type Schema = components['schemas'];
export type WorkItem = Omit<Schema['WorkItemDetail'], 'fieldValues'> & { fieldValues: Record<string, unknown> };
type Handler = (ctx: RequestContext) => Response | Promise<Response>;
export type WorkRoutes = [string, boolean, Record<string, Handler | [Handler, 'json']>][];

export interface WorkItemImageRecord {
  width: number;
  height: number;
}

// Shared by all people in this organization. Never store a caller's projected ACL in these rows.
export class WorkState {
  projects = new Map<string, Schema['WorkProject']>();
  products = new Map<string, Schema['WorkProduct']>();
  projectLinks = new Map<string, Schema['ProjectProductLink'][]>();
  items = new Map<string, WorkItem>();
  ranks = new Map<string, string>();
  images = new Map<string, Map<string, WorkItemImageRecord>>();
  features = new Map<string, Schema['FeatureDetail']>();
  releases = new Map<string, Schema['ReleaseDetail']>();
  sprints = new Map<string, Schema['WorkSprint']>();
  requests = new Map<string, Schema['WorkRequest']>();
  teamLinks = new Map<string, Map<string, Schema['TeamLink']>>();
  budgetGrants = new Map<string, Map<string, 'read' | 'manage'>>();
  teamDetachedItems = new Set<string>();
  teamDetachedRequests = new Set<string>();
  private counters = new Map<string, number>();
  private rankTail = 0n;

  nextKey(prefix: string): string {
    const next = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, next);
    return prefix + '-' + next;
  }

  /** Assigns a strictly-last integer rank so new items always appear after existing ones. */
  assignLastRank(itemId: string): string {
    let tail = this.rankTail;
    for (const raw of this.ranks.values()) {
      const intPart = raw.split('.')[0] ?? '0';
      const parsed = BigInt(intPart);
      const upper = raw.startsWith('-') ? parsed : parsed + (raw.includes('.') ? 1n : 0n);
      if (upper > tail) tail = upper;
    }
    const next = tail + 1n;
    this.rankTail = next;
    const formatted = next.toString();
    this.ranks.set(itemId, formatted);
    return formatted;
  }

  addImage(itemId: string, blobId: string, image: WorkItemImageRecord): void {
    const existing = this.images.get(itemId) ?? new Map<string, WorkItemImageRecord>();
    existing.set(blobId, image);
    this.images.set(itemId, existing);
  }

  hasImageBlob(blobId: string): boolean {
    for (const byItem of this.images.values()) {
      if (byItem.has(blobId)) return true;
    }
    return false;
  }

  createItem(title: string, assigneeId: string | null, reporterId: string, projectId: string | null,
    teamId: string | null, patch: Partial<WorkItem> = {}): WorkItem {
    const now = new Date().toISOString();
    const row: WorkItem = {
      title, assigneeId, reporterId, projectId, teamId, category: 'todo', priority: 'medium',
      acceptance: '', description: '', typeKey: 'task', isArchived: false, childTotalCount: 0,
      childDoneCount: 0, parentId: null, startOn: null, dueOn: null, publishOn: null, publishedAt: null,
      duplicateOfId: null, isBlocked: false, hasRestrictedBlockers: false, productContributions: [],
      labels: [], checklist: [], watcherIds: [], fieldValues: {}, productIds: [], featureIds: [],
      blockingIds: [], blockedByIds: [], childIds: [], relatedIds: [],
      capabilities: { canComment: false, canEdit: false, canManageLinks: false, canMove: false,
        canPromoteChecklist: false, canReparent: false, canTransition: false },
      ...patch, id: randomUuid(), createdAt: now, updatedAt: now, version: 1,
      key: this.nextKey(this.projects.get(projectId ?? '')?.key ?? 'WRK'),
    };
    this.items.set(row.id, row);
    this.assignLastRank(row.id);
    return row;
  }
}

export function workContext(ctx: RequestContext) {
  const auth = resolveCaller(ctx, ctx.init.headers, ctx.requestId);
  if (!auth.ok) return auth;
  const { caller } = auth;
  let state = ctx.store.work.get(caller.orgId);
  if (!state) {
    state = new WorkState();
    ctx.store.work.set(caller.orgId, state);
  }
  return { ok: true as const, caller, state, store: ctx.store, acl: workAccess(ctx, caller, state) };
}

export function workAccess(ctx: RequestContext, caller: CallerContext, state: WorkState) {
  const { userId, orgId, role } = caller;
  const admin = role === 'admin' || role === 'owner';
  const guest = role === 'guest';
  const leads = (id?: string | null) => {
    const team = id ? ctx.store.teams.get(id) : undefined;
    return team?.orgId === orgId && team.leadId === userId;
  };
  const project = (id: string, manage = false) => {
    const p = state.projects.get(id);
    if (!p) return false;
    const member = p.memberIds.includes(userId) || p.leadId === userId;
    const team = p.visibility === 'team' && (admin || leads(p.ownerTeamId) ||
      ctx.store.teamMembers.some(m => m.orgId === orgId && m.teamId === p.ownerTeamId && m.userId === userId));
    const visible = p.visibility === 'company' ? !guest : member || team;
    return visible && (!manage || (!guest && (admin || p.leadId === userId ||
      (p.visibility !== 'private' && leads(p.ownerTeamId)))));
  };
  const product = (id: string, manage = false) => {
    const p = state.products.get(id);
    if (!p) return false;
    const visible = p.ownerId === userId || p.memberIds.includes(userId) || (!guest && p.visibility === 'company');
    return visible && (!manage || (!guest && (admin || p.ownerId === userId)));
  };
  const item = (id: string) => {
    const row = state.items.get(id);
    if (!row) return false;
    if (row.projectId) return project(row.projectId);
    return row.assigneeId === userId || row.reporterId === userId || admin || (!guest &&
      (leads(row.teamId) || (!row.teamId && !state.teamDetachedItems.has(row.id) && row.category === 'triage' && [...ctx.store.teams.values()].some(t => leads(t.id)))));
  };
  return { admin, guest, leads, project, product, item };
}
