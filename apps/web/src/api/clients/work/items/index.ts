import type { Transport, TransportRequest } from '../../../http';
import type { components } from '../../../schema.gen';
import { randomUuid } from '../../../../lib/randomUuid';

type Schemas = components['schemas'];

export type WorkItemDetail = Schemas['WorkItemDetail'];
export type WorkItemSummary = Schemas['WorkItemSummary'];
export type WorkItemPage = Schemas['Page_WorkItemSummary'];
export type WorkComment = Schemas['WorkComment'];
export type WorkCommentPage = Schemas['Page_WorkComment'];
export type WorkHistoryEntry = Schemas['WorkHistoryEntry'];
export type WorkHistoryPage = Schemas['Page_WorkHistoryEntry'];
export type ChecklistEntry = Schemas['ChecklistEntry'];
export type WorkWatchers = Schemas['WorkWatchers'];
export type SavedWorkView = Schemas['SavedWorkView'];
export type SavedWorkViewPage = Schemas['Page_SavedWorkView'];
export type NewWorkItem = Schemas['NewWorkItem'];
export type PatchWorkItem = Schemas['PatchWorkItem'];
export type MoveWorkItem = Schemas['MoveWorkItem'];
export type ReparentWorkItem = Schemas['ReparentWorkItem'];
export type RankWorkItem = Schemas['RankWorkItem'];
export type TransitionWorkItem = Schemas['TransitionWorkItem'];
export type ReplaceWorkLinks = Schemas['ReplaceWorkLinks'];
export type BulkEditWorkItems = Schemas['BulkEditWorkItems'];
export type BulkEditResult = Schemas['BulkEditResult'];
export type NewChecklistEntry = Schemas['NewChecklistEntry'];
export type PatchChecklistEntry = Schemas['PatchChecklistEntry'];
export type PromoteChecklistRequest = Schemas['PromoteChecklistRequest'];
export type NewWorkComment = Schemas['NewWorkComment'];
export type ReplaceWatchers = Schemas['ReplaceWatchers'];
export type NewWorkView = Schemas['NewWorkView'];
export type PatchWorkView = Schemas['PatchWorkView'];
export type WorkItemImage = Schemas['WorkItemImage'];
export type RegisterWorkItemImage = Schemas['RegisterWorkItemImage'];
export type WorkImageDownloadResponse = Schemas['FileDownloadResponse'];
export type MentionCandidate = Schemas['MentionCandidate'];
export type MentionCandidatePage = Schemas['Page_MentionCandidate'];

export interface MentionCandidatesQuery extends PageQuery {
  q?: string;
}

/** Query for `GET /v1/work-items`; repeated dimensions accept one or many values. */
export interface WorkItemListQuery {
  q?: string;
  focusKind?: 'product' | 'project';
  focusId?: string;
  projectId?: string | string[];
  productId?: string | string[];
  featureId?: string | string[];
  teamId?: string | string[];
  assigneeId?: string | string[];
  typeId?: string | string[];
  typeKey?: string | string[];
  category?: string | string[];
  priority?: string | string[];
  sprintId?: string | string[];
  source?: string | string[];
  label?: string | string[];
  dueFromOn?: string;
  dueToOn?: string;
  isBlocked?: boolean;
  isUnassigned?: boolean;
  isUnassignedToProject?: boolean;
  isUnassignedToTeam?: boolean;
  archive?: 'exclude' | 'include' | 'only';
  sort?: string;
  limit?: number;
  cursor?: string;
}

export interface PageQuery {
  limit?: number;
  cursor?: string;
}

export interface WorkItemsRequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type RequestOptions = WorkItemsRequestOptions | string | AbortSignal;

const enc = encodeURIComponent;

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function normalizeOptions(options?: RequestOptions, signal?: AbortSignal): WorkItemsRequestOptions {
  if (options === undefined) return { signal };
  if (typeof options === 'string') return { idempotencyKey: options, signal };
  if (isAbortSignal(options)) return { signal: signal ?? options };
  return { idempotencyKey: options.idempotencyKey, signal: signal ?? options.signal };
}

function writeRequest(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  options: RequestOptions | undefined,
  requireIdempotencyKey = false,
  signal?: AbortSignal,
): TransportRequest {
  const normalized = normalizeOptions(options, signal);
  let key = normalized.idempotencyKey;
  if (requireIdempotencyKey && !key) key = randomUuid();
  const headers = key === undefined ? undefined : { 'Idempotency-Key': key };
  const request: TransportRequest = { method, path, signal: normalized.signal };
  if (headers !== undefined) request.headers = headers;
  if (body !== undefined) request.body = body;
  return request;
}

function appendValue(params: URLSearchParams, key: string, value: string | number | boolean | undefined): void {
  if (value === undefined) return;
  params.append(key, String(value));
}

function appendMany(
  params: URLSearchParams,
  key: string,
  value: string | string[] | undefined,
): void {
  if (value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) params.append(key, item);
  } else {
    params.append(key, value);
  }
}

export function workItemsListPath(query: WorkItemListQuery = {}): string {
  const params = new URLSearchParams();
  appendValue(params, 'q', query.q);
  appendValue(params, 'focusKind', query.focusKind);
  appendValue(params, 'focusId', query.focusId);
  appendMany(params, 'projectId', query.projectId);
  appendMany(params, 'productId', query.productId);
  appendMany(params, 'featureId', query.featureId);
  appendMany(params, 'teamId', query.teamId);
  appendMany(params, 'assigneeId', query.assigneeId);
  appendMany(params, 'typeId', query.typeId);
  appendMany(params, 'typeKey', query.typeKey);
  appendMany(params, 'category', query.category);
  appendMany(params, 'priority', query.priority);
  appendMany(params, 'sprintId', query.sprintId);
  appendMany(params, 'source', query.source);
  appendMany(params, 'label', query.label);
  appendValue(params, 'dueFromOn', query.dueFromOn);
  appendValue(params, 'dueToOn', query.dueToOn);
  appendValue(params, 'isBlocked', query.isBlocked);
  appendValue(params, 'isUnassigned', query.isUnassigned);
  appendValue(params, 'isUnassignedToProject', query.isUnassignedToProject);
  appendValue(params, 'isUnassignedToTeam', query.isUnassignedToTeam);
  appendValue(params, 'archive', query.archive);
  appendValue(params, 'sort', query.sort);
  appendValue(params, 'limit', query.limit);
  appendValue(params, 'cursor', query.cursor);
  const search = params.toString();
  return search === '' ? '/v1/work-items' : `/v1/work-items?${search}`;
}

function pagePath(base: string, query?: PageQuery): string {
  if (!query) return base;
  const params = new URLSearchParams();
  appendValue(params, 'limit', query.limit);
  appendValue(params, 'cursor', query.cursor);
  const search = params.toString();
  return search === '' ? base : `${base}?${search}`;
}

export function createWorkItemsClient(transport: Transport) {
  const itemPath = (itemId: string): string => `/v1/work-items/${enc(itemId)}`;
  const checklistPath = (itemId: string, entryId?: string): string => {
    const base = `${itemPath(itemId)}/checklist`;
    return entryId === undefined ? base : `${base}/${enc(entryId)}`;
  };
  const viewPath = (viewId: string): string => `/v1/work-views/${enc(viewId)}`;

  return {
    listWorkItems(query?: WorkItemListQuery, signal?: AbortSignal): Promise<WorkItemPage> {
      return transport.request<WorkItemPage>({
        method: 'GET',
        path: workItemsListPath(query),
        signal,
      });
    },

    getWorkItem(itemId: string, signal?: AbortSignal): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>({ method: 'GET', path: itemPath(itemId), signal });
    },

    createWorkItem(
      body: NewWorkItem,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>(
        writeRequest('POST', '/v1/work-items', body, options, true, signal),
      );
    },

    patchWorkItem(itemId: string, body: PatchWorkItem, signal?: AbortSignal): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>({
        method: 'PATCH',
        path: itemPath(itemId),
        body,
        signal,
      });
    },

    bulkEditWorkItems(
      body: BulkEditWorkItems,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<BulkEditResult> {
      return transport.request<BulkEditResult>(
        writeRequest('POST', '/v1/work-items/bulk-edit', body, options, false, signal),
      );
    },

    moveWorkItem(
      itemId: string,
      body: MoveWorkItem,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>(
        writeRequest('POST', `${itemPath(itemId)}/move`, body, options, false, signal),
      );
    },

    reparentWorkItem(
      itemId: string,
      body: ReparentWorkItem,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>(
        writeRequest('POST', `${itemPath(itemId)}/reparent`, body, options, false, signal),
      );
    },

    rankWorkItem(
      itemId: string,
      body: RankWorkItem,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<void> {
      return transport.request<void>(
        writeRequest('POST', `${itemPath(itemId)}/rank`, body, options, false, signal),
      );
    },

    transitionWorkItem(
      itemId: string,
      body: TransitionWorkItem,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>(
        writeRequest('POST', `${itemPath(itemId)}/transition`, body, options, false, signal),
      );
    },

    replaceWorkItemLinks(
      itemId: string,
      body: ReplaceWorkLinks,
      signal?: AbortSignal,
    ): Promise<WorkItemDetail> {
      return transport.request<WorkItemDetail>({
        method: 'PUT',
        path: `${itemPath(itemId)}/links`,
        body,
        signal,
      });
    },

    listWorkItemComments(
      itemId: string,
      query?: PageQuery,
      signal?: AbortSignal,
    ): Promise<WorkCommentPage> {
      return transport.request<WorkCommentPage>({
        method: 'GET',
        path: pagePath(`${itemPath(itemId)}/comments`, query),
        signal,
      });
    },

    createWorkItemComment(
      itemId: string,
      body: NewWorkComment,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<WorkComment> {
      return transport.request<WorkComment>(
        writeRequest('POST', `${itemPath(itemId)}/comments`, body, options, false, signal),
      );
    },

    listWorkItemMentionCandidates(
      itemId: string,
      query?: MentionCandidatesQuery,
      signal?: AbortSignal,
    ): Promise<MentionCandidatePage> {
      const params = new URLSearchParams();
      appendValue(params, 'q', query?.q);
      appendValue(params, 'limit', query?.limit);
      appendValue(params, 'cursor', query?.cursor);
      const search = params.toString();
      const path = `${itemPath(itemId)}/mention-candidates${search ? `?${search}` : ''}`;
      return transport.request<MentionCandidatePage>({ method: 'GET', path, signal });
    },

    registerWorkItemImage(
      itemId: string,
      body: RegisterWorkItemImage,
      signal?: AbortSignal,
    ): Promise<WorkItemImage> {
      return transport.request<WorkItemImage>({
        method: 'POST',
        path: `${itemPath(itemId)}/images`,
        body,
        signal,
      });
    },

    getWorkItemImageDownload(
      itemId: string,
      blobId: string,
      signal?: AbortSignal,
    ): Promise<WorkImageDownloadResponse> {
      return transport.request<WorkImageDownloadResponse>({
        method: 'GET',
        path: `${itemPath(itemId)}/images/${enc(blobId)}/download`,
        signal,
      });
    },

    replaceWorkItemWatchers(
      itemId: string,
      body: ReplaceWatchers,
      signal?: AbortSignal,
    ): Promise<WorkWatchers> {
      return transport.request<WorkWatchers>({
        method: 'PUT',
        path: `${itemPath(itemId)}/watchers`,
        body,
        signal,
      });
    },

    listWorkItemHistory(
      itemId: string,
      query?: PageQuery,
      signal?: AbortSignal,
    ): Promise<WorkHistoryPage> {
      return transport.request<WorkHistoryPage>({
        method: 'GET',
        path: pagePath(`${itemPath(itemId)}/history`, query),
        signal,
      });
    },

    addWorkItemChecklistEntry(
      itemId: string,
      body: NewChecklistEntry,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<ChecklistEntry> {
      return transport.request<ChecklistEntry>(
        writeRequest('POST', checklistPath(itemId), body, options, false, signal),
      );
    },

    patchWorkItemChecklistEntry(
      itemId: string,
      entryId: string,
      body: PatchChecklistEntry,
      signal?: AbortSignal,
    ): Promise<ChecklistEntry> {
      return transport.request<ChecklistEntry>({
        method: 'PATCH',
        path: checklistPath(itemId, entryId),
        body,
        signal,
      });
    },

    deleteWorkItemChecklistEntry(
      itemId: string,
      entryId: string,
      expectedVersion: number,
      signal?: AbortSignal,
    ): Promise<void> {
      const params = new URLSearchParams({ expectedVersion: String(expectedVersion) });
      return transport.request<void>({
        method: 'DELETE',
        path: `${checklistPath(itemId, entryId)}?${params.toString()}`,
        signal,
      });
    },

    promoteWorkItemChecklistEntry(
      itemId: string,
      entryId: string,
      body?: PromoteChecklistRequest | null,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<WorkItemDetail> {
      const path = `${checklistPath(itemId, entryId)}/promote`;
      return transport.request<WorkItemDetail>(
        writeRequest('POST', path, body === null ? undefined : body, options, false, signal),
      );
    },

    listWorkViews(query?: PageQuery, signal?: AbortSignal): Promise<SavedWorkViewPage> {
      return transport.request<SavedWorkViewPage>({
        method: 'GET',
        path: pagePath('/v1/work-views', query),
        signal,
      });
    },

    createWorkView(
      body: NewWorkView,
      options?: RequestOptions,
      signal?: AbortSignal,
    ): Promise<SavedWorkView> {
      return transport.request<SavedWorkView>(
        writeRequest('POST', '/v1/work-views', body, options, false, signal),
      );
    },

    getWorkView(viewId: string, signal?: AbortSignal): Promise<SavedWorkView> {
      return transport.request<SavedWorkView>({ method: 'GET', path: viewPath(viewId), signal });
    },

    patchWorkView(
      viewId: string,
      body: PatchWorkView,
      signal?: AbortSignal,
    ): Promise<SavedWorkView> {
      return transport.request<SavedWorkView>({
        method: 'PATCH',
        path: viewPath(viewId),
        body,
        signal,
      });
    },

    deleteWorkView(
      viewId: string,
      expectedVersion?: number,
      signal?: AbortSignal,
    ): Promise<void> {
      const query =
        expectedVersion === undefined
          ? ''
          : `?${new URLSearchParams({ expectedVersion: String(expectedVersion) }).toString()}`;
      return transport.request<void>({
        method: 'DELETE',
        path: `${viewPath(viewId)}${query}`,
        signal,
      });
    },
  };
}

export type WorkItemsClient = ReturnType<typeof createWorkItemsClient>;
