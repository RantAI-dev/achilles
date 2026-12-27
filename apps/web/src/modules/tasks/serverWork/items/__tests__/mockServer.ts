import type { MeResponse } from '../../../../../auth/__tests__/fakeServer';
import type { WorkItemApprovalLink } from '../../../../../api/clients/work/delivery';
import type { WorkFacets } from '../../../workQuery/contract';
import { createMockExtras } from './mockExtras';
import { listMockItems } from './mockListItems';

import {
  createFixtures,
  detailOf,
  type Schemas,
  type WorkDetail,
  GUEST_ID,
  MEMBER_ID,
  ORG_ID,
  OWNER_ID,
  PRODUCT_1,
  PROJECT_1,
  T0,
} from './mockFixtures';

export * from './mockFixtures';

export interface Recorded {
  method: string;
  pathname: string;
  search: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function apiError(status: number, code: string, message: string): Response {
  return json({ error: { code, message, requestId: 'req-test' } }, status);
}

export interface MockServerOptions {
  role?: 'owner' | 'member' | 'guest';
  pageSize?: number;
  isStorageConfigured?: boolean;
  maxUploadBytes?: number | null;
}

export function createMockServer(options: MockServerOptions = {}) {
  const role = options.role ?? 'owner';
  const currentUser =
    role === 'guest'
      ? { id: GUEST_ID, name: 'Taylor Guest', email: 'taylor@northstar.test' }
      : role === 'member'
        ? { id: MEMBER_ID, name: 'Jordan Member', email: 'jordan@rantai.test' }
        : { id: OWNER_ID, name: 'Alex Owner', email: 'alex@rantai.test' };
  const me: MeResponse = {
    user: { id: currentUser.id, email: currentUser.email, displayName: currentUser.name },
    organization: { id: ORG_ID, name: 'RantAI', role },
    capabilities: ['tasks', 'contacts'],
    isStorageConfigured: options.isStorageConfigured ?? true,
    maxUploadBytes: options.maxUploadBytes ?? null,
    maxMultipartUploadBytes: null,
  };
  const fixtures = createFixtures();
  const { directory, teamRows, projects, products, comments, history } = fixtures;
  const { details } = fixtures;
  const rankOrder: string[] = [...details.keys()];
  const approvalLinks = new Map<string, WorkItemApprovalLink[]>();
  const savedViews = new Map<string, Schemas['SavedWorkView']>();
  const registeredImages = new Map<string, Set<string>>();
  const requests: Recorded[] = [];
  let intercept: ((req: Recorded) => Response | null | Promise<Response | null>) | null = null;
  let nextId = 100;
  let nextKey = 5;

  function syncRelations(): void {
    for (const row of details.values()) {
      const children = [...details.values()].filter((child) => child.parentId === row.id);
      row.childIds = children.map((child) => child.id).sort();
      row.childTotalCount = children.length;
      row.childDoneCount = children.filter((child) => child.category === 'done').length;
      row.blockingIds = [...details.values()]
        .filter((other) => other.blockedByIds.includes(row.id))
        .map((other) => other.id)
        .sort();
      const hasOpenApproval = (approvalLinks.get(row.id) ?? []).some(
        (link) => link.status !== 'approved',
      );
      row.isBlocked = hasOpenApproval || row.blockedByIds.some((id) => {
        const blocker = details.get(id);
        return blocker !== undefined && !blocker.isArchived && blocker.category !== 'done' && blocker.category !== 'declined';
      });
      const reasons = new Map<string, string[]>();
      for (const productId of row.productIds) reasons.set(productId, ['direct']);
      if (row.projectId === PROJECT_1) {
        const existing = reasons.get(PRODUCT_1) ?? [];
        if (!existing.includes('project')) reasons.set(PRODUCT_1, [...existing, 'project']);
      }
      row.productContributions = [...reasons.entries()].map(([productId, list]) => ({ productId, reasons: list }));
      const guest = role === 'guest';
      const isAssignee = row.assigneeId === currentUser.id;
      const canEdit = !row.isArchived && (!guest || isAssignee);
      row.capabilities = {
        canEdit,
        canMove: !row.isArchived && !guest && row.parentId === null && row.childIds.length === 0,
        canReparent: !row.isArchived && !guest && row.typeKey !== 'epic',
        canTransition: canEdit && row.typeKey !== 'epic' && row.typeKey !== 'approval' && !row.isBlocked,
        canManageLinks: !row.isArchived && !guest,
        canComment: canEdit,
        canPromoteChecklist: !row.isArchived && !guest && row.typeKey !== 'approval',
      };
    }
  }

  function facetsOf(row: WorkDetail): WorkFacets {
    const fields = { ...((row.fieldValues ?? {}) as Record<string, unknown>) };
    return {
      products: row.productIds.map((id) => ({
        value: id,
        label: products.find((product) => product.id === id)?.name ?? 'Product',
      })),
      features: row.featureIds.map((id) => ({ value: id, label: id })),
      sprints: [],
      sources: [],
      description: row.description,
      fields,
    };
  }

  function summaryOf(row: WorkDetail): Schemas['WorkItemSummary'] & { facets: WorkFacets } {
    return {
      id: row.id,
      key: row.key,
      title: row.title,
      typeKey: row.typeKey,
      category: row.category,
      priority: row.priority,
      projectId: row.projectId,
      teamId: row.teamId,
      parentId: row.parentId,
      assigneeId: row.assigneeId,
      reporterId: row.reporterId,
      startOn: row.startOn,
      dueOn: row.dueOn,
      publishOn: row.publishOn,
      publishedAt: row.publishedAt,
      labels: [...row.labels],
      isArchived: row.isArchived,
      isBlocked: row.isBlocked,
      hasRestrictedBlockers: row.hasRestrictedBlockers,
      childDoneCount: row.childDoneCount,
      childTotalCount: row.childTotalCount,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      facets: facetsOf(row),
    };
  }

  function appendHistory(itemId: string, actorId: string, event: string, version: number, reason: string | null = null): void {
    const rows = history.get(itemId) ?? [];
    rows.push({
      id: `hist-${rows.length + 1}-${itemId.slice(0, 4)}`,
      itemId,
      actorId,
      event,
      version,
      reason,
      commentId: null,
      createdAt: new Date().toISOString(),
    });
    history.set(itemId, rows);
  }

  function bodyOf(init: RequestInit): unknown {
    if (typeof init.body !== 'string') return undefined;
    try {
      return JSON.parse(init.body);
    } catch {
      return undefined;
    }
  }

  const handleExtras = createMockExtras({
    role,
    currentUser,
    directory,
    comments,
    apiError,
    json,
    nextId: () => nextId++,
    details,
    savedViews,
    registeredImages,
    summaryOf,
    syncRelations,
    appendHistory,
  });

  async function dispatch(req: Recorded): Promise<Response> {
    const { method, pathname, search, body } = req;
    const handled = handleExtras(req);
    if (handled) return handled;
    if (method === 'GET' && pathname === '/v1/projects') {
      const offset = Number(search.get('cursor') ?? '0') || 0;
      const limit = Number(search.get('limit') ?? 50);
      const page = projects.slice(offset, offset + limit);
      return json({ data: page, nextCursor: offset + limit < projects.length ? String(offset + limit) : null });
    }
    if (method === 'GET' && pathname === '/v1/products') {
      return json({ data: products, nextCursor: null });
    }
    if (method === 'GET' && pathname === '/v1/teams') {
      return json({ data: teamRows, nextCursor: null });
    }
    if (method === 'GET' && pathname === '/v1/contacts/directory') {
      return json({ data: directory, nextCursor: null });
    }
    if (pathname === '/v1/work-items' && method === 'GET') {
      return listMockItems(search, { details, rankOrder, summaryOf, syncRelations, pageSize: options.pageSize, json });
    }
    if (pathname === '/v1/work-items' && method === 'POST') {
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      const input = body as Partial<Schemas['NewWorkItem']>;
      if (!input.title || !input.typeKey) {
        return apiError(400, 'invalid_request', 'Check the highlighted fields.');
      }
      const id = `0193b2c4-9999-7999-8999-${String(nextId++).padStart(12, '0')}`;
      const key = `WRK-${nextKey++}`;
      const row = detailOf(id, key, {
        title: input.title,
        typeKey: input.typeKey,
        priority: input.priority ?? 'medium',
        projectId: input.projectId ?? null,
        teamId: input.teamId ?? null,
        parentId: input.parentId ?? null,
        assigneeId: input.assigneeId ?? null,
        reporterId: currentUser.id,
        startOn: input.startOn ?? null,
        dueOn: input.dueOn ?? null,
        publishOn: input.publishOn ?? null,
        description: input.description ?? '',
        acceptance: input.acceptance ?? '',
        labels: input.labels ?? [],
        productIds: input.productIds ?? [],
        checklist: (input.checklist ?? []).map((text, index) => ({
          id: `check-${id.slice(-4)}-${index}`,
          itemId: id,
          position: index,
          text,
          isDone: false,
          promotedItemId: null,
          createdAt: T0,
          updatedAt: T0,
        })),
      });
      details.set(id, row);
      if (Array.isArray(input.imageBlobIds) && input.imageBlobIds.length > 0) {
        registeredImages.set(id, new Set(input.imageBlobIds));
      }
      rankOrder.push(id);
      appendHistory(id, currentUser.id, 'created', 1);
      syncRelations();
      return json(row, 201);
    }

    const itemMatch = /^\/v1\/work-items\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (!itemMatch) return apiError(404, 'not_found', 'Not found.');
    const itemId = decodeURIComponent(itemMatch[1]!);
    const rest = itemMatch[2] ?? '';
    const row = details.get(itemId);
    if (!row) return apiError(404, 'not_found', 'Not found.');

    if (rest === 'approval-requests' && method === 'GET') {
      return json({ data: approvalLinks.get(itemId) ?? [], nextCursor: null });
    }
    if (rest === 'approval-requests' && method === 'POST') {
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      const input = body as {
        expectedVersion: number;
        approverId: string;
        title?: string;
        description?: string;
        stepName?: string;
      };
      if (input.expectedVersion !== row.version) {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      if (!input.approverId || typeof input.approverId !== 'string') {
        return apiError(400, 'invalid_request', 'Check the highlighted fields.');
      }
      const now = new Date().toISOString();
      row.version += 1;
      row.updatedAt = now;
      const link: WorkItemApprovalLink = {
        id: `approval-${nextId++}`,
        itemId,
        requestId: `request-${nextId++}`,
        requestNumber: `REQ-${nextId++}`,
        requestVersion: 1,
        stepId: `step-${nextId++}`,
        stepName: input.stepName ?? 'Approval',
        approverId: input.approverId,
        revision: 1,
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        reason: null,
        version: 1,
        itemVersion: row.version,
        createdAt: now,
        updatedAt: now,
      };
      approvalLinks.set(itemId, [...(approvalLinks.get(itemId) ?? []), link]);
      appendHistory(itemId, currentUser.id, 'approval_requested', row.version);
      syncRelations();
      return json(link, 201);
    }
    if (rest === '' && method === 'GET') {
      syncRelations();
      return json(row);
    }
    if (rest === '' && method === 'PATCH') {
      const input = body as { expectedVersion: number; changes: Record<string, unknown> };
      if (role === 'guest' && (input.changes.assigneeId !== undefined || input.changes.teamId !== undefined)) {
        return apiError(403, 'permission_denied', 'Permission denied.');
      }
      if (input.expectedVersion !== row.version) {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      Object.assign(row, input.changes);
      if (input.changes.title === null) row.title = '';
      row.version += 1;
      row.updatedAt = new Date().toISOString();
      appendHistory(itemId, currentUser.id, 'updated', row.version);
      syncRelations();
      return json(row);
    }
    if (rest === 'rank' && method === 'POST') {
      const input = body as { beforeId?: string | null; afterId?: string | null };
      if (role === 'guest' && row.assigneeId !== currentUser.id) {
        return apiError(403, 'permission_denied', 'Permission denied.');
      }
      if (row.isArchived) return apiError(409, 'conflict', 'The request conflicts with the current state.');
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
    if (rest === 'transition' && method === 'POST') {
      const input = body as { expectedVersion: number; category: string; reason?: string | null };
      syncRelations();
      if (input.expectedVersion !== row.version || row.typeKey === 'epic') {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      if (['in_progress', 'in_review', 'done'].includes(input.category) && row.isBlocked) {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      const previous = row.category;
      row.category = input.category;
      row.version += 1;
      row.updatedAt = new Date().toISOString();
      appendHistory(itemId, currentUser.id, input.category === 'done' ? 'completed' : previous === 'done' ? 'reopened' : 'transitioned', row.version, input.reason ?? null);
      syncRelations();
      return json(row);
    }
    if (rest === 'reparent' && method === 'POST') {
      const input = body as { expectedVersion: number; parentId?: string | null };
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      syncRelations();
      if (input.expectedVersion !== row.version || row.typeKey === 'epic') {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      if (input.parentId && !details.has(input.parentId)) return apiError(404, 'not_found', 'Not found.');
      row.parentId = input.parentId ?? null;
      row.version += 1;
      row.updatedAt = new Date().toISOString();
      appendHistory(itemId, currentUser.id, 'reparented', row.version);
      syncRelations();
      return json(row);
    }
    if (rest === 'move' && method === 'POST') {
      const input = body as { expectedVersion: number; projectId?: string | null; teamId?: string | null };
      syncRelations();
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      if (input.expectedVersion !== row.version || row.parentId !== null || row.childIds.length > 0) {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      row.projectId = input.projectId ?? null;
      row.teamId = input.teamId ?? null;
      row.version += 1;
      row.updatedAt = new Date().toISOString();
      appendHistory(itemId, currentUser.id, 'moved', row.version);
      syncRelations();
      return json(row);
    }
    if (rest === 'links' && method === 'PUT') {
      const input = body as {
        expectedVersion: number;
        productIds: string[];
        featureIds: string[];
        blockedByIds: string[];
        relatedIds: string[];
        duplicateOfId: string | null;
      };
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      if (input.expectedVersion !== row.version) {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      row.productIds = input.productIds;
      row.featureIds = input.featureIds;
      row.blockedByIds = input.blockedByIds;
      row.relatedIds = input.relatedIds;
      row.duplicateOfId = input.duplicateOfId;
      row.version += 1;
      row.updatedAt = new Date().toISOString();
      appendHistory(itemId, currentUser.id, 'links_updated', row.version);
      syncRelations();
      return json(row);
    }
    if (rest === 'comments' && method === 'GET') {
      const rows = comments.get(itemId) ?? [];
      return json({ data: rows, nextCursor: null });
    }
    if (rest === 'comments' && method === 'POST') {
      const input = body as { body: string; replyToId?: string | null; mentionIds?: string[] };
      const text = (input.body ?? '').trim();
      if (!text) return apiError(400, 'invalid_request', 'Check the highlighted fields.');
      const comment: Schemas['WorkComment'] = {
        id: `comment-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        itemId,
        actorId: currentUser.id,
        replyToId: input.replyToId ?? null,
        body: text,
        attachmentIds: [],
        mentionIds: Array.isArray(input.mentionIds) ? [...new Set(input.mentionIds)] : [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      comments.set(itemId, [...(comments.get(itemId) ?? []), comment]);
      return json(comment, 201);
    }
    if (rest === 'watchers' && method === 'PUT') {
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      const input = body as { userIds: string[] };
      row.watcherIds = [...new Set(input.userIds)].sort();
      syncRelations();
      return json({ itemId, userIds: row.watcherIds });
    }
    if (rest === 'history' && method === 'GET') {
      return json({ data: history.get(itemId) ?? [], nextCursor: null });
    }
    if (rest === 'checklist' && method === 'POST') {
      const input = body as { expectedVersion: number; text: string };
      if (input.expectedVersion !== row.version) {
        return apiError(409, 'conflict', 'The request conflicts with the current state.');
      }
      const text = (input.text ?? '').trim();
      if (!text) return apiError(400, 'invalid_request', 'Check the highlighted fields.');
      const entry: Schemas['ChecklistEntry'] = {
        id: `check-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        itemId,
        position: row.checklist.reduce((max, item) => Math.max(max, item.position), -1) + 1,
        text,
        isDone: false,
        promotedItemId: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      row.checklist = [...row.checklist, entry];
      row.version += 1;
      row.updatedAt = new Date().toISOString();
      syncRelations();
      return json(entry, 201);
    }
    const checkMatch = /^checklist\/([^/]+)(?:\/(promote))?$/.exec(rest);
    if (checkMatch) {
      const entryId = decodeURIComponent(checkMatch[1]!);
      const promote = checkMatch[2] === 'promote';
      const entry = row.checklist.find((item) => item.id === entryId);
      if (!entry) return apiError(404, 'not_found', 'Not found.');
      if (promote && method === 'POST') {
        if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
        const input = (body ?? {}) as { expectedVersion?: number };
        if (entry.promotedItemId) {
          const existing = details.get(entry.promotedItemId);
          if (existing) return json(existing, 200);
        }
        if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) {
          return apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        if (entry.isDone) return apiError(409, 'conflict', 'The request conflicts with the current state.');
        const childId = `0193b2c4-9999-7999-8999-${String(nextId++).padStart(12, '0')}`;
        const child = detailOf(childId, `WRK-${nextKey++}`, {
          title: entry.text,
          typeKey: 'task',
          parentId: row.id,
          projectId: row.projectId,
          teamId: row.teamId,
          assigneeId: row.assigneeId,
          priority: row.priority,
          dueOn: row.dueOn,
          productIds: [...row.productIds],
        });
        details.set(childId, child);
        entry.promotedItemId = childId;
        entry.updatedAt = new Date().toISOString();
        row.version += 1;
        row.updatedAt = new Date().toISOString();
        appendHistory(row.id, currentUser.id, 'checklist_promoted', row.version);
        appendHistory(childId, currentUser.id, 'created', 1);
        syncRelations();
        return json(child, 201);
      }
      if (method === 'PATCH') {
        const input = body as { expectedVersion: number; isDone?: boolean; text?: string };
        if (input.expectedVersion !== row.version) {
          return apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        if (entry.promotedItemId) return apiError(409, 'conflict', 'The request conflicts with the current state.');
        if (input.text !== undefined) entry.text = input.text.trim();
        if (input.isDone !== undefined) entry.isDone = input.isDone;
        entry.updatedAt = new Date().toISOString();
        row.version += 1;
        row.updatedAt = new Date().toISOString();
        syncRelations();
        return json(entry);
      }
      if (method === 'DELETE') {
        const expected = Number(search.get('expectedVersion') ?? '0');
        if (expected !== row.version) {
          return apiError(409, 'conflict', 'The request conflicts with the current state.');
        }
        if (entry.promotedItemId) return apiError(409, 'conflict', 'The request conflicts with the current state.');
        row.checklist = row.checklist.filter((item) => item.id !== entryId);
        row.version += 1;
        row.updatedAt = new Date().toISOString();
        syncRelations();
        return new Response(null, { status: 204 });
      }
    }
    return apiError(404, 'not_found', 'Not found.');
  }

  const fakeFetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, 'http://localhost');
    const headerMap = new Map<string, string>();
    const rawHeaders = init.headers as
      | Headers
      | [string, string][]
      | Record<string, string>
      | undefined;
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((value, key) => headerMap.set(key.toLowerCase(), value));
    } else if (Array.isArray(rawHeaders)) {
      for (const [key, value] of rawHeaders) headerMap.set(key.toLowerCase(), value);
    } else if (rawHeaders) {
      for (const [key, value] of Object.entries(rawHeaders)) {
        headerMap.set(key.toLowerCase(), value);
      }
    }
    const request: Recorded = {
      method: (init.method ?? 'GET').toUpperCase(),
      pathname: url.pathname,
      search: url.searchParams,
      body: bodyOf(init),
      headers: Object.fromEntries(headerMap.entries()),
    };
    requests.push(request);
    if (intercept) {
      const intercepted = await intercept(request);
      if (intercepted) return intercepted;
    }
    return dispatch(request);
  };

  syncRelations();
  return {
    me,
    role,
    currentUser,
    fetch: fakeFetch,
    requests,
    state: { details, comments, history, approvalLinks, views: savedViews, projects, registeredImages },
    setIntercept(fn: typeof intercept) {
      intercept = fn;
    },
    apiError,
    json,
  };
}

export type MockServer = ReturnType<typeof createMockServer>;
