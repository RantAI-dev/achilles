import type { Schemas } from './mockFixtures';
import type { WorkDetail } from './mockFixtures';

export interface MockExtrasDeps {
  role: 'owner' | 'member' | 'guest';
  currentUser: { id: string };
  apiError: (status: number, code: string, message: string) => Response;
  json: (body: unknown, status?: number) => Response;
  nextId: () => number;
  details: Map<string, WorkDetail>;
  savedViews: Map<string, Schemas['SavedWorkView']>;
  summaryOf: (row: WorkDetail) => Schemas['WorkItemSummary'] & { facets: unknown };
  syncRelations: () => void;
  appendHistory: (itemId: string, actorId: string, event: string, version: number, reason?: string | null) => void;
}

export interface MockExtraRequest {
  method: string;
  pathname: string;
  search: URLSearchParams;
  body: unknown;
}

export function createMockExtras(d: MockExtrasDeps) {
  return function handleExtras(req: MockExtraRequest): Response | null {
    const { method, pathname, search, body } = req;
    if (pathname === '/v1/work-items/bulk-edit' && method === 'POST') {
      if (d.role === 'guest') return d.apiError(403, 'permission_denied', 'Permission denied.');
      const input = body as { targets?: { id: string; expectedVersion: number }[]; changes?: Record<string, unknown> };
      const targets = input.targets ?? [];
      const changes = input.changes ?? {};
      if (targets.length === 0 || targets.length > 100) return d.apiError(400, 'invalid_request', 'Check /targets.');
      if (new Set(targets.map((target) => target.id)).size !== targets.length) {
        return d.apiError(400, 'invalid_request', 'Check /targets.');
      }
      if (changes.priority !== undefined && !['low', 'medium', 'high', 'urgent'].includes(String(changes.priority))) {
        return d.apiError(400, 'invalid_request', 'Check /changes/priority.');
      }
      const pending: WorkDetail[] = [];
      for (const target of targets) {
        const row = d.details.get(target.id);
        if (!row) return d.apiError(404, 'not_found', 'Not found.');
        if (row.version !== target.expectedVersion) {
          return d.apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        if (row.isArchived && changes.isArchived !== false) {
          return d.apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        pending.push(row);
      }
      const now = new Date().toISOString();
      for (const row of pending) {
        const { title, description, acceptance, priority, assigneeId, teamId, startOn, dueOn, publishOn, publishedAt, labels, fieldValues, isArchived } = changes;
        if (title !== undefined) row.title = title === null ? '' : String(title);
        if (description !== undefined) row.description = description === null ? '' : String(description);
        if (acceptance !== undefined) row.acceptance = acceptance === null ? '' : String(acceptance);
        if (priority !== undefined) row.priority = String(priority);
        if (assigneeId !== undefined) row.assigneeId = String(assigneeId);
        if (teamId !== undefined) row.teamId = teamId === null ? null : String(teamId);
        if (startOn !== undefined) row.startOn = startOn === null ? null : String(startOn);
        if (dueOn !== undefined) row.dueOn = dueOn === null ? null : String(dueOn);
        if (publishOn !== undefined) row.publishOn = publishOn === null ? null : String(publishOn);
        if (publishedAt !== undefined) row.publishedAt = publishedAt === null ? null : String(publishedAt);
        if (labels !== undefined) row.labels = Array.isArray(labels) ? labels.map(String) : [];
        if (fieldValues !== undefined) row.fieldValues = (fieldValues ?? {}) as WorkDetail['fieldValues'];
        if (isArchived !== undefined) row.isArchived = Boolean(isArchived);
        row.version += 1;
        row.updatedAt = now;
        d.appendHistory(row.id, d.currentUser.id, 'updated', row.version);
      }
      d.syncRelations();
      return d.json({ items: pending.map(d.summaryOf) });
    }

    if (pathname === '/v1/work-views') {
      if (method === 'GET') {
        const limit = Math.min(Number(search.get('limit') ?? 50), 100);
        const offset = Number(search.get('cursor') ?? '0') || 0;
        const rows = [...d.savedViews.values()]
          .filter((view) => view.ownerId === d.currentUser.id)
          .sort((a, b) => a.id.localeCompare(b.id));
        const page = rows.slice(offset, offset + limit);
        return d.json({ data: page, nextCursor: offset + limit < rows.length ? String(offset + limit) : null });
      }
      if (method === 'POST') {
        if (d.role === 'guest') return d.apiError(403, 'permission_denied', 'Permission denied.');
        const input = body as Partial<Schemas['NewWorkView']>;
        const name = String(input.name ?? '').trim();
        if (name.length < 1 || name.length > 120) return d.apiError(400, 'invalid_request', 'Check /name.');
        if ([...d.savedViews.values()].some((view) => view.ownerId === d.currentUser.id && view.name === name)) {
          return d.apiError(409, 'conflict', 'A saved view with this name already exists.');
        }
        const filters = (input.filters ?? {}) as Record<string, unknown>;
        const allowed = ['q','projectId','productId','featureId','teamId','assigneeId','typeId','typeKey','category','priority','sprintId','source','label','dueFromOn','dueToOn','isBlocked','isUnassignedToProject','isUnassignedToTeam','archive','explorer'];
        if (Object.keys(filters).some((key) => !allowed.includes(key))) {
          return d.apiError(400, 'invalid_request', 'Check /filters.');
        }
        const layouts = ['list', 'board', 'timeline', 'calendar', 'table'];
        const layout = input.layout ?? 'list';
        if (!layouts.includes(layout)) return d.apiError(400, 'invalid_request', 'Check /layout.');
        const groupBy = input.groupBy ?? null;
        if (groupBy !== null && !['none','category','status','priority','assignee','team','project','type','product'].includes(groupBy)) {
          return d.apiError(400, 'invalid_request', 'Check /groupBy.');
        }
        const sort = input.sort ?? 'dueOn';
        if (!['dueOn','createdAt','updatedAt','priority','title','key','id'].includes(sort.replace(/^-/, ''))) {
          return d.apiError(400, 'invalid_request', 'Check /sort.');
        }
        const now = new Date().toISOString();
        const view: Schemas['SavedWorkView'] = {
          id: `view-${d.nextId()}`,
          ownerId: d.currentUser.id,
          name,
          filters: filters as Schemas['SavedWorkView']['filters'],
          sort,
          layout,
          groupBy,
          columns: input.columns ?? [],
          schemaVersion: 1,
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        d.savedViews.set(view.id, view);
        return d.json(view, 201);
      }
    }

    const viewMatch = /^\/v1\/work-views\/([^/]+)$/.exec(pathname);
    if (viewMatch) {
      const viewId = decodeURIComponent(viewMatch[1]!);
      const view = d.savedViews.get(viewId);
      if (!view || view.ownerId !== d.currentUser.id) return d.apiError(404, 'not_found', 'Not found.');
      if (method === 'GET') return d.json(view);
      if (method === 'PATCH') {
        if (d.role === 'guest') return d.apiError(403, 'permission_denied', 'Permission denied.');
        const input = body as Partial<Schemas['PatchWorkView']>;
        if (input.expectedVersion !== view.version) {
          return d.apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        if (input.name !== undefined && input.name !== null) {
          const name = input.name.trim();
          if (name.length < 1 || name.length > 120) return d.apiError(400, 'invalid_request', 'Check /name.');
          if ([...d.savedViews.values()].some((row) => row.id !== view.id && row.ownerId === d.currentUser.id && row.name === name)) {
            return d.apiError(409, 'conflict', 'A saved view with this name already exists.');
          }
          view.name = name;
        }
        if (input.filters !== undefined && input.filters !== null) {
          view.filters = input.filters as Schemas['SavedWorkView']['filters'];
        }
        if (input.sort !== undefined && input.sort !== null) view.sort = input.sort;
        if (input.layout !== undefined && input.layout !== null) view.layout = input.layout;
        if ('groupBy' in input) view.groupBy = input.groupBy ?? null;
        if (input.columns !== undefined && input.columns !== null) view.columns = input.columns;
        view.version += 1;
        view.updatedAt = new Date().toISOString();
        d.savedViews.set(view.id, view);
        return d.json(view);
      }
      if (method === 'DELETE') {
        if (d.role === 'guest') return d.apiError(403, 'permission_denied', 'Permission denied.');
        const expected = search.get('expectedVersion');
        if (expected !== null && Number(expected) !== view.version) {
          return d.apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        d.savedViews.delete(view.id);
        return new Response(null, { status: 204 });
      }
    }

    return null;
  };
}
