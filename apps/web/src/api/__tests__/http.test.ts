import { describe, expect, it } from 'bun:test';
import { ApiError } from '../errors';
import { createFetchTransport } from '../http';

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

function envelope(status: number, code: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return new Response(
    JSON.stringify({ error: { code, message: 'm', requestId: 'req-1', ...extra } }),
    { status, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-1', ...headers } }
  );
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error('expected the call to fail');
}

describe('createFetchTransport', () => {
  it('joins the base url, sends credentials and a JSON body, and parses JSON', async () => {
    const { calls, fetch } = fakeFetch(() => Response.json({ ok: true }));
    const t = createFetchTransport({ fetch, baseUrl: 'https://api.example.com' });
    const out = await t.request<{ ok: boolean }>({ method: 'POST', path: '/v1/auth/login', body: { email: 'a@b.c' } });
    expect(out).toEqual({ ok: true });
    expect(calls[0].url).toBe('https://api.example.com/v1/auth/login');
    expect(calls[0].init.credentials).toBe('include');
    expect(calls[0].init.method).toBe('POST');
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('Accept')).toBe('application/json');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ email: 'a@b.c' });
  });

  it('uses a same-origin path when the base is empty and sends no body or content type on GET', async () => {
    const { calls, fetch } = fakeFetch(() => Response.json({}));
    await createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'GET', path: '/v1/auth/me' });
    expect(calls[0].url).toBe('/v1/auth/me');
    expect(calls[0].init.body).toBeUndefined();
    expect(new Headers(calls[0].init.headers).get('Content-Type')).toBeNull();
  });

  it('resolves a 204 to undefined', async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 204 }));
    const out = await createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'POST', path: '/v1/auth/logout' });
    expect(out).toBeUndefined();
  });

  it('turns an error envelope into an ApiError with code, request id and field errors', async () => {
    const errors = [{ field: '/password', code: 'too_short', message: 'm' }];
    const { fetch } = fakeFetch(() => envelope(400, 'invalid_request', { errors }));
    const err = await rejection(
      createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'POST', path: '/v1/auth/invites/accept', body: {} })
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe('invalid_request');
    expect(err.requestId).toBe('req-1');
    expect(err.fieldErrors).toEqual(errors);
    expect(err.retryAfterSeconds).toBeNull();
  });

  it('reads Retry-After seconds on rate limiting', async () => {
    const { fetch } = fakeFetch(() => envelope(429, 'rate_limited', {}, { 'Retry-After': '42' }));
    const err = await rejection(
      createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'POST', path: '/v1/auth/login', body: {} })
    );
    expect(err.code).toBe('rate_limited');
    expect(err.retryAfterSeconds).toBe(42);
  });

  it('maps a body that is not an envelope by status, taking the request id from the header', async () => {
    const { fetch } = fakeFetch(({ url }) =>
      url.endsWith('/a')
        ? new Response('<html>bad gateway</html>', { status: 502, headers: { 'X-Request-Id': 'gw-1' } })
        : new Response('nope', { status: 404 })
    );
    const t = createFetchTransport({ fetch, baseUrl: '' });
    const a = await rejection(t.request({ method: 'GET', path: '/a' }));
    expect(a.status).toBe(502);
    expect(a.code).toBe('internal');
    expect(a.requestId).toBe('gw-1');
    const b = await rejection(t.request({ method: 'GET', path: '/b' }));
    expect(b.status).toBe(404);
    expect(b.code).toBe('invalid_request');
    expect(b.requestId).toBe('');
  });

  it('turns a network failure into status 0, code unavailable', async () => {
    const fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof globalThis.fetch;
    const err = await rejection(createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'GET', path: '/v1/x' }));
    expect(err.status).toBe(0);
    expect(err.code).toBe('unavailable');
  });

  it('forwards the abort signal and rethrows an abort unchanged', async () => {
    const controller = new AbortController();
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    let seenSignal: AbortSignal | null | undefined;
    const fetch = (async (_input: string, init?: RequestInit) => {
      seenSignal = init?.signal;
      throw abort;
    }) as unknown as typeof globalThis.fetch;
    controller.abort();
    let caught: unknown;
    try {
      await createFetchTransport({ fetch, baseUrl: '' }).request({ method: 'GET', path: '/v1/x', signal: controller.signal });
    } catch (err) {
      caught = err;
    }
    expect(seenSignal).toBe(controller.signal);
    expect(caught).toBe(abort);
  });

  it('calls onUnauthorized once on a 401 from a data path, and never from the auth form paths', async () => {
    let count = 0;
    const { fetch } = fakeFetch(() => envelope(401, 'unauthenticated'));
    const t = createFetchTransport({ fetch, baseUrl: '', onUnauthorized: () => count++ });
    for (const path of ['/v1/auth/me', '/v1/auth/login', '/v1/auth/invites/accept', '/v1/auth/password-resets/confirm']) {
      await rejection(t.request({ method: path === '/v1/auth/me' ? 'GET' : 'POST', path, body: {} }));
    }
    expect(count).toBe(0);
    await rejection(t.request({ method: 'GET', path: '/v1/channels' }));
    await rejection(t.request({ method: 'GET', path: '/v1/channels' }));
    expect(count).toBe(1);
  });

  it('does not call onUnauthorized for a 403 or for a 401 with another code', async () => {
    let count = 0;
    const { fetch } = fakeFetch(({ url }) => (url.endsWith('/a') ? envelope(403, 'permission_denied') : envelope(401, 'other')));
    const t = createFetchTransport({ fetch, baseUrl: '', onUnauthorized: () => count++ });
    await rejection(t.request({ method: 'GET', path: '/a' }));
    await rejection(t.request({ method: 'GET', path: '/b' }));
    expect(count).toBe(0);
  });
});
