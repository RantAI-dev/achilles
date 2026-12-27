import type { Transport, TransportRequest } from '../../../http';
import type { components } from '../../../schema.gen';
import { randomUuid } from '../../../../lib/randomUuid';

type Schemas = components['schemas'];

export type ResourceRef = Schemas['ResourceRef'];
export type AttachResourceLink = Schemas['AttachResourceLink'];
export type ResourceLinkCapabilities = Schemas['ResourceLinkCapabilities'];
export type ItemResourceLinkResponse = Schemas['ItemResourceLinkResponse'];
export type ItemResourceLinkPage = Schemas['Page_ItemResourceLinkResponse'];
export type BacklinkRow = Schemas['BacklinkRow'];
export type BacklinkPage = Schemas['Page_BacklinkRow'];
export type CaptureDraft = Schemas['CaptureDraft'];
export type CaptureInput = Schemas['CaptureInput'];
export type CaptureResult = Schemas['CaptureResult'];
export type NewContextDocument = Schemas['NewContextDocument'];
export type PatchContextDocument = Schemas['PatchContextDocument'];
export type ContextDocumentResponse = Schemas['ContextDocumentResponse'];
export type ContextDocumentPage = Schemas['Page_ContextDocumentResponse'];
export type BaseProjectionPage = Schemas['BaseProjectionPage'];
export type CalendarMarker = Schemas['CalendarMarker'];
export type CalendarMarkerPage = Schemas['CalendarMarkerPage'];

export interface PageQuery {
  limit?: number;
  cursor?: string | null;
}

export interface BacklinkQuery extends PageQuery {
  sourceModule: string;
  resourceType: string;
  resourceId: string;
  partType?: string | null;
  partId?: string | null;
  includeParts?: boolean;
}

export interface BaseWorkItemsQuery extends PageQuery {
  focusKind?: string;
  focusId?: string;
  fields?: string;
  groupBy?: string;
  query?: string;
}

export interface CalendarMarkersQuery extends PageQuery {
  fromOn: string;
  toOn: string;
  focusKind?: string;
  focusId?: string;
}

export interface RequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type MutationOptions = RequestOptions;
export type PageParams = PageQuery;

export type SignalArg = AbortSignal | RequestOptions | undefined;
export type KeyArg = RequestOptions | string | AbortSignal | undefined;

const enc = encodeURIComponent;

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AbortSignal).aborted === 'boolean' &&
    typeof (value as AbortSignal).addEventListener === 'function'
  );
}

function signalOf(options?: SignalArg): AbortSignal | undefined {
  if (options === undefined) return undefined;
  if (isAbortSignal(options)) return options;
  return options.signal;
}

function normalizeOptions(
  options?: KeyArg,
  signal?: AbortSignal,
): RequestOptions {
  if (options === undefined) return { signal };
  if (typeof options === 'string') return { idempotencyKey: options, signal };
  if (isAbortSignal(options)) return { signal: signal ?? options };
  return { idempotencyKey: options.idempotencyKey, signal: signal ?? options.signal };
}

function writeRequest(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body: unknown,
  options: KeyArg,
  requireIdempotencyKey = false,
  signal?: AbortSignal,
): TransportRequest {
  const normalized = normalizeOptions(options, signal);
  const key =
    normalized.idempotencyKey ?? (requireIdempotencyKey ? randomUuid() : undefined);
  const request: TransportRequest = { method, path, signal: normalized.signal };
  if (key !== undefined) request.headers = { 'Idempotency-Key': key };
  if (body !== undefined) request.body = body;
  return request;
}

function append(
  params: URLSearchParams,
  key: string,
  value: string | number | undefined | null,
): void {
  if (value === undefined || value === null) return;
  params.append(key, String(value));
}

function pageQuery(query?: PageQuery): string {
  const params = new URLSearchParams();
  append(params, 'limit', query?.limit);
  append(params, 'cursor', query?.cursor);
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

function backlinkQuery(query: BacklinkQuery): string {
  const params = new URLSearchParams();
  append(params, 'sourceModule', query.sourceModule);
  append(params, 'resourceType', query.resourceType);
  append(params, 'resourceId', query.resourceId);
  append(params, 'partType', query.partType);
  append(params, 'partId', query.partId);
  if (query.includeParts !== undefined) {
    append(params, 'includeParts', query.includeParts ? 'true' : 'false');
  }
  append(params, 'limit', query.limit);
  append(params, 'cursor', query.cursor);
  return `?${params.toString()}`;
}

function baseQuery(query?: BaseWorkItemsQuery): string {
  const params = new URLSearchParams();
  append(params, 'focusKind', query?.focusKind);
  append(params, 'focusId', query?.focusId);
  append(params, 'fields', query?.fields);
  append(params, 'groupBy', query?.groupBy);
  append(params, 'query', query?.query);
  append(params, 'limit', query?.limit);
  append(params, 'cursor', query?.cursor);
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

function markersQuery(query: CalendarMarkersQuery): string {
  const params = new URLSearchParams();
  append(params, 'fromOn', query.fromOn);
  append(params, 'toOn', query.toOn);
  append(params, 'focusKind', query.focusKind);
  append(params, 'focusId', query.focusId);
  append(params, 'limit', query.limit);
  append(params, 'cursor', query.cursor);
  return `?${params.toString()}`;
}

/** Typed client for Work resource links, captures, context Docs, and read-only projections. */
export function createWorkResourcesClient(transport: Transport) {
  const itemPath = (itemId: string): string => `/v1/work-items/${enc(itemId)}`;
  const linksPath = (itemId: string): string => `${itemPath(itemId)}/resource-links`;
  const docPath = (kind: string, id: string): string =>
    `/v1/work-contexts/${enc(kind)}/${enc(id)}/documents`;

  const client = {
    listItemResourceLinks(
      itemId: string,
      query?: PageQuery,
      options?: SignalArg,
    ): Promise<ItemResourceLinkPage> {
      return transport.request<ItemResourceLinkPage>({
        method: 'GET',
        path: `${linksPath(itemId)}${pageQuery(query)}`,
        signal: signalOf(options),
      });
    },

    attachItemResourceLink(
      itemId: string,
      body: AttachResourceLink,
      options?: KeyArg,
      signal?: AbortSignal,
    ): Promise<ItemResourceLinkResponse> {
      return transport.request<ItemResourceLinkResponse>(
        writeRequest('POST', linksPath(itemId), body, options, true, signal),
      );
    },

    unlinkItemResourceLink(
      itemId: string,
      linkId: string,
      expectedVersion: number,
      options?: SignalArg,
    ): Promise<void> {
      const params = new URLSearchParams({ expectedVersion: String(expectedVersion) });
      return transport.request<void>({
        method: 'DELETE',
        path: `${linksPath(itemId)}/${enc(linkId)}?${params.toString()}`,
        signal: signalOf(options),
      });
    },

    reverseResourceLinks(
      query: BacklinkQuery,
      options?: SignalArg,
    ): Promise<BacklinkPage> {
      return transport.request<BacklinkPage>({
        method: 'GET',
        path: `/v1/work-resource-links${backlinkQuery(query)}`,
        signal: signalOf(options),
      });
    },

    createCapture(
      body: CaptureInput,
      options?: KeyArg,
      signal?: AbortSignal,
    ): Promise<CaptureResult> {
      return transport.request<CaptureResult>(
        writeRequest('POST', '/v1/work-captures', body, options, true, signal),
      );
    },

    listDocuments(
      kind: string,
      id: string,
      query?: PageQuery,
      options?: SignalArg,
    ): Promise<ContextDocumentPage> {
      return transport.request<ContextDocumentPage>({
        method: 'GET',
        path: `${docPath(kind, id)}${pageQuery(query)}`,
        signal: signalOf(options),
      });
    },

    linkDocument(
      kind: string,
      id: string,
      body: NewContextDocument,
      options?: KeyArg,
      signal?: AbortSignal,
    ): Promise<ContextDocumentResponse> {
      return transport.request<ContextDocumentResponse>(
        writeRequest('POST', docPath(kind, id), body, options, true, signal),
      );
    },

    patchDocument(
      kind: string,
      id: string,
      linkId: string,
      body: PatchContextDocument,
      options?: SignalArg,
    ): Promise<ContextDocumentResponse> {
      return transport.request<ContextDocumentResponse>({
        method: 'PATCH',
        path: `${docPath(kind, id)}/${enc(linkId)}`,
        body,
        signal: signalOf(options),
      });
    },

    deleteDocument(
      kind: string,
      id: string,
      linkId: string,
      options?: SignalArg,
    ): Promise<void> {
      return transport.request<void>({
        method: 'DELETE',
        path: `${docPath(kind, id)}/${enc(linkId)}`,
        signal: signalOf(options),
      });
    },

    listWorkItemsSource(
      query?: BaseWorkItemsQuery,
      options?: SignalArg,
    ): Promise<BaseProjectionPage> {
      return transport.request<BaseProjectionPage>({
        method: 'GET',
        path: `/v1/base/sources/work/items${baseQuery(query)}`,
        signal: signalOf(options),
      });
    },

    getCalendarSource(kind: 'product' | 'project' | 'item', id: string, signal?: AbortSignal) {
      return transport.request<{ enabled: boolean }>({
        method: 'GET', path: `/v1/me/work-calendars/${kind}/${encodeURIComponent(id)}`, signal,
      });
    },
    setCalendarSource(kind: 'product' | 'project' | 'item', id: string, enabled: boolean) {
      return transport.request<void>({
        method: enabled ? 'PUT' : 'DELETE', path: `/v1/me/work-calendars/${kind}/${encodeURIComponent(id)}`,
      });
    },
    personalMarkers(query: CalendarMarkersQuery, signal?: AbortSignal) {
      return transport.request<CalendarMarkerPage>({
        method: 'GET', path: `/v1/me/work-calendar-markers${markersQuery(query)}`, signal,
      });
    },

    listCalendarMarkers(
      query: CalendarMarkersQuery,
      options?: SignalArg,
    ): Promise<CalendarMarkerPage> {
      return transport.request<CalendarMarkerPage>({
        method: 'GET',
        path: `/v1/work-calendar-markers${markersQuery(query)}`,
        signal: signalOf(options),
      });
    },
  };

  return {
    ...client,
    listWorkItemResourceLinks: client.listItemResourceLinks,
    attachWorkItemResourceLink: client.attachItemResourceLink,
    unlinkWorkItemResourceLink: client.unlinkItemResourceLink,
    reverseWorkResourceLinks: client.reverseResourceLinks,
    createWorkCapture: client.createCapture,
    listWorkContextDocuments: client.listDocuments,
    linkWorkContextDocument: client.linkDocument,
    patchWorkContextDocument: client.patchDocument,
    unlinkWorkContextDocument: client.deleteDocument,
    listBaseWorkItems: client.listWorkItemsSource,
    listWorkCalendarMarkers: client.listCalendarMarkers,
  };
}

export type WorkResourcesClient = ReturnType<typeof createWorkResourcesClient>;
