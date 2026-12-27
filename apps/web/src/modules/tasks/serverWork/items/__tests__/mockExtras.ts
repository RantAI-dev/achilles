import type { Schemas, WorkDetail } from './mockFixtures';

export const ALLOWED_MOCK_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const MAX_MOCK_DESCRIPTION_CHARS = 20_000;
export const MAX_MOCK_ACCEPTANCE_CHARS = 10_000;
export const MAX_MOCK_CHECKLIST_STEPS = 100;
export const MAX_MOCK_CHECKLIST_STEP_CHARS = 160;

export function validateMockCreateEssentials(input: Partial<Schemas['NewWorkItem']>): string | null {
  if ((input.description ?? '').length > MAX_MOCK_DESCRIPTION_CHARS) {
    return 'Keep description under 20,000 characters.';
  }
  if ((input.acceptance ?? '').length > MAX_MOCK_ACCEPTANCE_CHARS) {
    return 'Keep acceptance criteria under 10,000 characters.';
  }
  const checklist = input.checklist ?? [];
  if (checklist.length > MAX_MOCK_CHECKLIST_STEPS) {
    return 'Use at most 100 checklist steps.';
  }
  for (const step of checklist) {
    const trimmed = step.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_MOCK_CHECKLIST_STEP_CHARS) {
      return 'Each checklist step must be 1 to 160 characters.';
    }
  }
  return null;
}

export function handleMockRank(args: {
  role: 'owner' | 'member' | 'guest';
  itemId: string;
  row: WorkDetail;
  body: unknown;
  projects: readonly Schemas['WorkProject'][];
  details: Map<string, WorkDetail>;
  rankOrder: string[];
  apiError: (status: number, code: string, message: string) => Response;
}): Response {
  const { role, itemId, row, body, projects, details, rankOrder, apiError } = args;
  if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
  const inArchivedProject = Boolean(
    row.projectId && projects.find((project) => project.id === row.projectId)?.state === 'archived',
  );
  if (row.isArchived || inArchivedProject) {
    return apiError(409, 'conflict', 'The request conflicts with the current state.');
  }
  const input = (body ?? {}) as { beforeId?: string | null; afterId?: string | null };
  const hasBefore = typeof input.beforeId === 'string' && input.beforeId.length > 0;
  const hasAfter = typeof input.afterId === 'string' && input.afterId.length > 0;
  if (hasBefore === hasAfter) return apiError(400, 'invalid_request', 'Check the highlighted fields.');
  const anchorId = (hasBefore ? input.beforeId : input.afterId)!;
  if (anchorId === itemId) return apiError(400, 'invalid_request', 'Check the highlighted fields.');
  if (!details.has(anchorId)) return apiError(404, 'not_found', 'Not found.');
  const without = rankOrder.filter((id) => id !== itemId);
  const pos = without.indexOf(anchorId);
  if (pos < 0) without.push(itemId);
  else without.splice(hasBefore ? pos : pos + 1, 0, itemId);
  rankOrder.splice(0, rankOrder.length, ...without);
  return new Response(null, { status: 204 });
}

export interface MockBlobRecord {
  id: string;
  contentType: string;
  sizeBytes: number;
  ready: boolean;
}

export interface MockExtrasDeps {
  role: 'owner' | 'member' | 'guest';
  currentUser: { id: string };
  directory: readonly Schemas['DirectoryEntryResponse'][];
  projects: readonly Schemas['WorkProject'][];
  teamRows: readonly Schemas['TeamResponse'][];
  comments: Map<string, Schemas['WorkComment'][]>;
  blobs: Map<string, MockBlobRecord>;
  apiError: (status: number, code: string, message: string) => Response;
  json: (body: unknown, status?: number) => Response;
  nextId: () => number;
  details: Map<string, WorkDetail>;
  savedViews: Map<string, Schemas['SavedWorkView']>;
  registeredImages: Map<string, Set<string>>;
  summaryOf: (row: WorkDetail) => Schemas['WorkItemSummary'] & { facets: unknown };
  syncRelations: () => void;
  appendHistory: (itemId: string, actorId: string, event: string, version: number, reason?: string | null) => void;
}

export function canMockUserReadItem(
  userId: string,
  row: WorkDetail,
  directory: readonly Schemas['DirectoryEntryResponse'][],
  projects: readonly Schemas['WorkProject'][],
  teamRows: readonly Schemas['TeamResponse'][],
): boolean {
  const user = directory.find((entry) => entry.id === userId);
  if (!user) return false;
  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const isGuest = user.role === 'guest';
  if (row.projectId) {
    const project = projects.find((entry) => entry.id === row.projectId);
    if (!project) return false;
    if (project.visibility === 'company') {
      return !isGuest || row.assigneeId === userId;
    }
    if (project.visibility === 'private') {
      return !isGuest && (project.leadId === userId || project.memberIds.includes(userId));
    }
    return (
      isAdmin ||
      project.leadId === userId ||
      project.memberIds.includes(userId) ||
      (project.ownerTeamId != null && user.teamIds.includes(project.ownerTeamId))
    );
  }
  return (
    isAdmin ||
    row.assigneeId === userId ||
    row.reporterId === userId ||
    (!isGuest && row.teamId !== null && teamRows.some((t) => t.id === row.teamId && t.leadId === userId))
  );
}

export interface MockExtraRequest {
  method: string;
  pathname: string;
  search: URLSearchParams;
  body: unknown;
}

export function createMockExtras(d: MockExtrasDeps) {
  const { blobs } = d;
  let blobSeq = 1;
  const canRead = (userId: string, row: WorkDetail) =>
    canMockUserReadItem(userId, row, d.directory, d.projects, d.teamRows);

  return function handleExtras(req: MockExtraRequest): Response | null {
    const { method, pathname, search, body } = req;

    // Blob upload & download endpoints (for image tests).
    if (pathname === '/v1/blobs' && method === 'POST') {
      const input = body as { filename: string; contentType: string; sizeBytes: number; sha256: string };
      const id = `11111111-1111-4111-8111-${String(blobSeq++).padStart(12, '0')}`;
      const now = new Date().toISOString();
      blobs.set(id, { id, contentType: input.contentType, sizeBytes: input.sizeBytes, ready: false });
      return d.json(
        {
          blob: {
            id,
            filename: input.filename,
            contentType: input.contentType,
            sizeBytes: input.sizeBytes,
            sha256: input.sha256,
            status: 'pending',
            createdAt: now,
            uploadedAt: null,
            expiresAt: now,
          },
          upload: {
            method: 'PUT',
            url: `https://blobs.demo.invalid/demo-uploads/${id}?token=tok-${id}`,
            headers: [{ name: 'Content-Type', value: input.contentType }],
            expiresAt: now,
          },
        },
        201,
      );
    }
    if (pathname.startsWith('/demo-uploads/') && method === 'PUT') {
      return new Response(null, { status: 200 });
    }
    if (pathname.startsWith('/demo-downloads/') && method === 'GET') {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }
    const blobComplete = /^\/v1\/blobs\/([^/]+)\/complete$/.exec(pathname);
    if (blobComplete && method === 'POST') {
      const id = decodeURIComponent(blobComplete[1]!);
      const rec = blobs.get(id);
      if (!rec) return d.apiError(404, 'not_found', 'Not found.');
      rec.ready = true;
      const now = new Date().toISOString();
      return d.json({
        blob: {
          id,
          filename: 'image.png',
          contentType: rec.contentType,
          sizeBytes: rec.sizeBytes,
          sha256: '0'.repeat(64),
          status: 'ready',
          createdAt: now,
          uploadedAt: now,
          expiresAt: now,
        },
      });
    }
    const blobDelete = /^\/v1\/blobs\/([^/]+)$/.exec(pathname);
    if (blobDelete && method === 'DELETE') {
      blobs.delete(decodeURIComponent(blobDelete[1]!));
      return new Response(null, { status: 204 });
    }

    const workImgMatch = /^\/v1\/work-items\/([^/]+)\/images(?:\/([^/]+)\/download)?$/.exec(pathname);
    if (workImgMatch) {
      const itemId = decodeURIComponent(workImgMatch[1]!);
      const blobId = workImgMatch[2] ? decodeURIComponent(workImgMatch[2]) : null;
      const row = d.details.get(itemId);
      if (!row || !canRead(d.currentUser.id, row)) {
        return d.apiError(404, 'not_found', 'Not found.');
      }
      if (!blobId && method === 'POST') {
        d.syncRelations();
        if (d.role === 'guest') return d.apiError(403, 'permission_denied', 'Permission denied.');
        if (row.isArchived) return d.apiError(409, 'conflict', 'The request conflicts with the current state.');
        const input = body as { blobId: string };
        const rec = blobs.get(input.blobId);
        if (!rec || !rec.ready) return d.apiError(404, 'not_found', 'Not found.');
        if (!ALLOWED_MOCK_IMAGE_TYPES.has(rec.contentType)) {
          return d.apiError(
            400,
            'invalid_request',
            'Use a JPEG, PNG, WebP or GIF image of at most 16384 by 16384 pixels.',
          );
        }
        const set = d.registeredImages.get(itemId) ?? new Set<string>();
        set.add(input.blobId);
        d.registeredImages.set(itemId, set);
        return d.json(
          {
            blobId: input.blobId,
            width: 640,
            height: 480,
            contentType: rec.contentType,
            sizeBytes: rec.sizeBytes,
          },
          201,
        );
      }
      if (blobId && method === 'GET') {
        const set = d.registeredImages.get(itemId);
        if (!set?.has(blobId)) return d.apiError(404, 'not_found', 'Not found.');
        return d.json({
          url: `https://blobs.demo.invalid/demo-downloads/${blobId}`,
          contentType: 'image/png',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
    }

    const commentMatch = /^\/v1\/work-items\/([^/]+)\/comments$/.exec(pathname);
    if (commentMatch) {
      const itemId = decodeURIComponent(commentMatch[1]!);
      const row = d.details.get(itemId);
      if (!row || !canRead(d.currentUser.id, row)) return d.apiError(404, 'not_found', 'Not found.');
      if (method === 'GET') {
        return d.json({ data: d.comments.get(itemId) ?? [], nextCursor: null });
      }
      if (method === 'POST') {
        d.syncRelations();
        if (row.isArchived) return d.apiError(409, 'conflict', 'The request conflicts with the current state.');
        if (!row.capabilities.canComment) return d.apiError(403, 'permission_denied', 'Permission denied.');
        const input = body as { body: string; replyToId?: string | null; mentionIds?: string[] };
        const text = (input.body ?? '').trim();
        if (!text || text.length > 10_000) return d.apiError(400, 'invalid_request', 'Check the highlighted fields.');
        const rawMentions = Array.isArray(input.mentionIds) ? input.mentionIds : [];
        if (rawMentions.length > 50 || rawMentions.some((uid) => !canRead(uid, row))) {
          return d.apiError(400, 'invalid_request', 'Every mentioned user must be an active member who can read this work item.');
        }
        const comment: Schemas['WorkComment'] = {
          id: `comment-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          itemId,
          actorId: d.currentUser.id,
          replyToId: input.replyToId ?? null,
          body: text,
          attachmentIds: [],
          mentionIds: [...new Set(rawMentions)],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        d.comments.set(itemId, [...(d.comments.get(itemId) ?? []), comment]);
        return d.json(comment, 201);
      }
    }

    const mentionMatch = /^\/v1\/work-items\/([^/]+)\/mention-candidates$/.exec(pathname);
    if (mentionMatch && method === 'GET') {
      const itemId = decodeURIComponent(mentionMatch[1]!);
      const row = d.details.get(itemId);
      if (!row || !canRead(d.currentUser.id, row)) {
        return d.apiError(404, 'not_found', 'Not found.');
      }
      const q = (search.get('q') ?? '').trim().toLowerCase();
      const guestAllowed =
        d.role === 'guest'
          ? new Set<string>([
              ...(row.assigneeId ? [row.assigneeId] : []),
              row.reporterId,
              ...row.watcherIds,
              ...(d.comments.get(itemId) ?? []).map((c) => c.actorId),
            ])
          : null;
      const data = d.directory
        .filter((u) => {
          if (u.id === d.currentUser.id) return false;
          if (!canRead(u.id, row)) return false;
          if (guestAllowed && !guestAllowed.has(u.id)) return false;
          if (q && !u.displayName.toLowerCase().includes(q)) return false;
          return true;
        })
        .sort((a, b) => a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase()))
        .map((u) => ({ id: u.id, displayName: u.displayName, isGuest: u.role === 'guest' }));
      return d.json({ data, nextCursor: null });
    }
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
      if (typeof changes.description === 'string' && changes.description.length > MAX_MOCK_DESCRIPTION_CHARS) {
        return d.apiError(400, 'invalid_request', 'Check /changes/description.');
      }
      if (typeof changes.acceptance === 'string' && changes.acceptance.length > MAX_MOCK_ACCEPTANCE_CHARS) {
        return d.apiError(400, 'invalid_request', 'Check /changes/acceptance.');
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
        if (assigneeId !== undefined) row.assigneeId = assigneeId === null ? null : String(assigneeId);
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
        const allowed = ['q','projectId','productId','featureId','teamId','assigneeId','isUnassigned','typeId','typeKey','category','priority','sprintId','source','label','dueFromOn','dueToOn','isBlocked','isUnassignedToProject','isUnassignedToTeam','archive','explorer'];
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
        if (!['rank','dueOn','createdAt','updatedAt','priority','title','key','id'].includes(sort.replace(/^-/, ''))) {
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
