import type { MeResponse } from '../../../../../auth/__tests__/fakeServer';
import type { WorkItemApprovalLink } from '../../../../../api/clients/work/delivery';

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
    isStorageConfigured: false,
    maxUploadBytes: null,
  };
  const fixtures = createFixtures();
  const { directory, teamRows, projects, products, comments, history } = fixtures;
  const { details } = fixtures;
  const approvalLinks = new Map<string, WorkItemApprovalLink[]>();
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

  function summaryOf(row: WorkDetail): Schemas['WorkItemSummary'] {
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

  function listItems(query: URLSearchParams): Response {
    syncRelations();
    let rows = [...details.values()].map(summaryOf);
    const getAll = (name: string) => query.getAll(name).filter(Boolean);
    const archive = query.get('archive') ?? 'exclude';
    if (archive === 'exclude') rows = rows.filter((row) => !row.isArchived);
    if (archive === 'only') rows = rows.filter((row) => row.isArchived);
    const q = (query.get('q') ?? '').trim().toLowerCase();
    if (q) {
      rows = rows.filter((row) => {
        const detail = details.get(row.id)!;
        return `${row.key} ${row.title} ${detail.description} ${row.labels.join(' ')}`.toLowerCase().includes(q);
      });
    }
    for (const projectId of getAll('projectId')) rows = rows.filter((row) => row.projectId === projectId);
    if (query.get('isUnassignedToProject') === 'true') rows = rows.filter((row) => row.projectId === null);
    const productIds = getAll('productId');
    if (productIds.length > 0) {
      rows = rows.filter((row) => {
        const detail = details.get(row.id)!;
        return productIds.some((id) => detail.productContributions.some((c) => c.productId === id));
      });
    }
    for (const teamId of getAll('teamId')) rows = rows.filter((row) => row.teamId === teamId);
    if (query.get('isUnassignedToTeam') === 'true') rows = rows.filter((row) => row.teamId === null);
    for (const assigneeId of getAll('assigneeId')) rows = rows.filter((row) => row.assigneeId === assigneeId);
    for (const typeKey of getAll('typeKey')) rows = rows.filter((row) => row.typeKey === typeKey);
    for (const category of getAll('category')) rows = rows.filter((row) => row.category === category);
    for (const priority of getAll('priority')) rows = rows.filter((row) => row.priority === priority);
    for (const label of getAll('label')) rows = rows.filter((row) => row.labels.includes(label));
    const dueFrom = query.get('dueFromOn');
    const dueTo = query.get('dueToOn');
    if (dueFrom) rows = rows.filter((row) => row.dueOn !== null && row.dueOn! >= dueFrom);
    if (dueTo) rows = rows.filter((row) => row.dueOn !== null && row.dueOn! <= dueTo);
    if (query.get('isBlocked') === 'true') rows = rows.filter((row) => row.isBlocked);
    if (query.get('isBlocked') === 'false') rows = rows.filter((row) => !row.isBlocked);
    const sort = query.get('sort') ?? 'dueOn';
    const desc = sort.startsWith('-');
    const field = desc ? sort.slice(1) : sort;
    const priorityRank: Record<string, number> = { low: 1, medium: 2, high: 3, urgent: 4 };
    const keyOf = (row: Schemas['WorkItemSummary']): string | number => {
      if (field === 'priority') return priorityRank[row.priority] ?? 0;
      if (field === 'title') return row.title.toLowerCase();
      if (field === 'key') return row.key;
      if (field === 'updatedAt') return row.updatedAt;
      if (field === 'dueOn') return row.dueOn ?? '9999-12-31';
      return row.id;
    };
    rows.sort((a, b) => {
      const ka = keyOf(a);
      const kb = keyOf(b);
      if (ka !== kb) return (ka < kb ? -1 : 1) * (desc ? -1 : 1);
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const limit = options.pageSize ?? Math.min(Number(query.get('limit') ?? 50), 100);
    const offset = Number(query.get('cursor') ?? '0') || 0;
    const page = rows.slice(offset, offset + limit);
    const nextCursor = offset + limit < rows.length ? String(offset + limit) : null;
    return json({ data: page, nextCursor });
  }

  function bodyOf(init: RequestInit): unknown {
    if (!init.body) return undefined;
    return JSON.parse(String(init.body));
  }

  async function dispatch(req: Recorded): Promise<Response> {
    const { method, pathname, search, body } = req;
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
    if (pathname === '/v1/work-items' && method === 'GET') return listItems(search);
    if (pathname === '/v1/work-items' && method === 'POST') {
      if (role === 'guest') return apiError(403, 'permission_denied', 'Permission denied.');
      const input = body as Partial<Schemas['NewWorkItem']>;
      if (!input.title || !input.typeKey || !input.assigneeId) {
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
        assigneeId: input.assigneeId,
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
      const input = body as { body: string; replyToId?: string | null };
      const text = (input.body ?? '').trim();
      if (!text) return apiError(400, 'invalid_request', 'Check the highlighted fields.');
      const comment: Schemas['WorkComment'] = {
        id: `comment-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        itemId,
        actorId: currentUser.id,
        replyToId: input.replyToId ?? null,
        body: text,
        attachmentIds: [],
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
    state: { details, comments, history, approvalLinks },
    setIntercept(fn: typeof intercept) {
      intercept = fn;
    },
    apiError,
    json,
  };
}

export type MockServer = ReturnType<typeof createMockServer>;
