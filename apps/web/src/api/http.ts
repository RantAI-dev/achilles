import { ApiError, type ErrorEnvelope } from './errors';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface TransportRequest {
  method: HttpMethod;
  path: string;
  body?: unknown;
  /** Raw bytes (a thumbnail PUT) instead of JSON: sent with its own Content-Type, never JSON-encoded. */
  rawBody?: { body: Blob; contentType: string };
  /** Extra request headers, such as `Idempotency-Key`; `Accept` and `Content-Type` stay the transport's. */
  headers?: Record<string, string>;
  /**
   * `bytes` answers with the body as a `Uint8Array` and `text` as a string, instead of parsed JSON; errors stay the envelope.
   * `bytesWithHeaders` answers `{ bytes, headers }`.
   */
  responseType?: 'bytes' | 'text' | 'bytesWithHeaders';
  /** A 401 rejects with the `ApiError` and leaves the page: `onUnauthorized` is not called, nor its one call used up. */
  keepPageOnUnauthorized?: true;
  signal?: AbortSignal;
}

export interface Transport {
  request<T>(req: TransportRequest): Promise<T>;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FetchTransportOptions {
  fetch: FetchLike;
  baseUrl: string;
  onUnauthorized?: () => void;
}

const UNAUTHORIZED_EXEMPT_PATHS = new Set([
  '/v1/auth/me',
  '/v1/auth/login',
  '/v1/auth/invites/accept',
  '/v1/auth/password-resets/confirm',
]);

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (value === null || typeof value !== 'object') return false;
  const err = (value as Record<string, unknown>).error;
  if (err === null || typeof err !== 'object') return false;
  const body = err as Record<string, unknown>;
  return (
    typeof body.code === 'string' &&
    typeof body.message === 'string' &&
    typeof body.requestId === 'string'
  );
}

function parseRetryAfterSeconds(header: string | null): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number.parseInt(trimmed, 10);
}

function withLeadingSlash(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

function joinBaseUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${withLeadingSlash(path)}`;
}

/**
 * HTTP JSON transport shared by the real server (`globalThis.fetch`) and the in-process demo
 * (`DemoFetch`), so both sides parse envelopes and map failures identically.
 */
export function createFetchTransport(options: FetchTransportOptions): Transport {
  const { fetch: fetchFn, baseUrl, onUnauthorized } = options;
  let unauthorizedFired = false;

  return {
    async request<T>(req: TransportRequest): Promise<T> {
      const headers = new Headers(req.headers);
      const bytesWithHeaders = req.responseType === 'bytesWithHeaders';
      const bytes = req.responseType === 'bytes' || bytesWithHeaders;
      const text = req.responseType === 'text';
      const accept = bytes ? 'application/octet-stream, ' : text ? 'text/*, ' : '';
      headers.set('Accept', `${accept}application/json`);
      const init: RequestInit = {
        method: req.method,
        credentials: 'include',
        headers,
        signal: req.signal,
      };
      if (req.rawBody !== undefined) {
        headers.set('Content-Type', req.rawBody.contentType);
        init.body = req.rawBody.body;
      } else if (req.body !== undefined) {
        headers.set('Content-Type', 'application/json');
        init.body = JSON.stringify(req.body);
      }

      let res: Response;
      try {
        res = await fetchFn(joinBaseUrl(baseUrl, req.path), init);
      } catch (err) {
        if (req.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        throw new ApiError({
          status: 0,
          code: 'unavailable',
          message: 'The service is temporarily unavailable. Try again later.',
        });
      }

      if (res.ok) {
        if (res.status === 204) {
          return undefined as T;
        }
        if (bytesWithHeaders) {
          return { bytes: new Uint8Array(await res.arrayBuffer()), headers: new Headers(res.headers) } as T;
        }
        if (bytes) return new Uint8Array(await res.arrayBuffer()) as T;
        if (text) return (await res.text()) as T;
        return (await res.json()) as T;
      }

      const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('Retry-After'));
      let parsed: unknown = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }

      const apiError = isErrorEnvelope(parsed)
        ? new ApiError({
            status: res.status,
            code: parsed.error.code,
            message: parsed.error.message,
            requestId: parsed.error.requestId,
            fieldErrors: Array.isArray(parsed.error.errors) ? parsed.error.errors : [],
            retryAfterSeconds,
          })
        : new ApiError({
            status: res.status,
            code: res.status >= 500 ? 'internal' : 'invalid_request',
            message: res.status >= 500 ? 'Something went wrong on our side.' : 'The request is not valid.',
            requestId: res.headers.get('X-Request-Id') ?? '',
            retryAfterSeconds,
          });

      const pathname = withLeadingSlash(req.path).split(/[?#]/)[0];
      if (
        !req.keepPageOnUnauthorized &&
        apiError.status === 401 &&
        apiError.code === 'unauthenticated' &&
        !UNAUTHORIZED_EXEMPT_PATHS.has(pathname) &&
        !unauthorizedFired
      ) {
        unauthorizedFired = true;
        onUnauthorized?.();
      }

      throw apiError;
    },
  };
}
