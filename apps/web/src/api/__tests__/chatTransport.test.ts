// W1-9 acceptance: request headers, the external fetch per route, the chat client's idempotency header,
// presigned uploads, and the socket's ticket in api mode. Written by the lead before the build; do not
// edit to make them pass.
import { describe, expect, it } from 'bun:test';
import { uploadFile } from '../clients/blobs';
import { sendMessage } from '../clients/chat';
import type { ApiConfig } from '../config';
import { isApiError } from '../errors';
import { createFetchTransport, type FetchLike, type Transport, type TransportRequest } from '../http';
import { createTransportRouter } from '../router';
import { createAppRuntime } from '../runtime';

function recording(): { t: Transport; calls: TransportRequest[]; answers: unknown[] } {
  const calls: TransportRequest[] = [];
  const answers: unknown[] = [];
  return {
    calls,
    answers,
    t: {
      async request<T>(req: TransportRequest): Promise<T> {
        calls.push(req);
        return answers.shift() as T;
      },
    },
  };
}

describe('fetch transport headers', () => {
  it('sends extra headers and keeps its own Accept and Content-Type', async () => {
    let seen: Headers | null = null;
    const t = createFetchTransport({
      baseUrl: '',
      fetch: async (_input, init) => {
        seen = new Headers(init?.headers);
        return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
    });
    await t.request({ method: 'POST', path: '/v1/x', body: { a: 1 }, headers: { 'Idempotency-Key': 'k-1', Accept: 'text/html' } });
    expect(seen!.get('idempotency-key')).toBe('k-1');
    expect(seen!.get('accept')).toBe('application/json');
    expect(seen!.get('content-type')).toBe('application/json');
  });
});

describe('chat client', () => {
  it('puts the Idempotency-Key in a header and leaves attachmentIds out when there are none', async () => {
    const { t, calls } = recording();
    await sendMessage(t, 'c1', 'k-abc', 'hello');
    await sendMessage(t, 'c1', 'k-def', 'file', ['b1']);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/conversations/c1/messages', headers: { 'Idempotency-Key': 'k-abc' }, body: { body: 'hello' } });
    expect(calls[1].body).toEqual({ body: 'file', attachmentIds: ['b1'] });
  });
});

describe('external fetch per route', () => {
  const ok = (tag: string): FetchLike => async () => new Response(tag, { status: 200 });
  const plain: Transport = { request: async () => undefined as never };

  it('goes to the api fetch, the demo fetch, or 404 by the feature route', async () => {
    let route: 'api' | 'demo' | 'hidden' = 'api';
    const router = createTransportRouter({
      auth: plain,
      api: plain,
      demo: plain,
      apiExternal: ok('api'),
      demoExternal: ok('demo'),
      route: () => route,
    });
    expect(await (await router.external('chat')('https://s3.example/x', { method: 'PUT' })).text()).toBe('api');
    route = 'demo';
    expect(await (await router.external('chat')('https://s3.example/x')).text()).toBe('demo');
    route = 'hidden';
    try {
      await router.external('chat')('https://s3.example/x');
      throw new Error('expected a 404');
    } catch (err) {
      expect(isApiError(err) && err.status === 404 && err.code === 'not_found').toBe(true);
    }
  });
});

describe('presigned upload', () => {
  const created = {
    blob: { id: 'b1' },
    upload: { method: 'PUT', url: 'https://s3.example/up?sig=1', expiresAt: '2026-12-04T08:45:00.000Z', headers: [{ name: 'content-type', value: 'text/plain' }, { name: 'x-amz-checksum-sha256', value: 'abc' }] },
  };
  const file = { name: 'notes.txt', type: 'text/plain', size: 3, arrayBuffer: async () => new TextEncoder().encode('abc').buffer as ArrayBuffer };

  it('creates the blob with the sha256, PUTs the bytes with exactly the signed headers, then completes', async () => {
    const { t, calls, answers } = recording();
    answers.push(created, { blob: { id: 'b1', status: 'ready' } });
    const puts: { url: string; init?: RequestInit }[] = [];
    const blob = await uploadFile(t, async (url, init) => {
      puts.push({ url, init });
      return new Response(null, { status: 200 });
    }, file);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/blobs' });
    expect(calls[0].body).toEqual({
      filename: 'notes.txt',
      contentType: 'text/plain',
      sizeBytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    });
    expect(puts.length).toBe(1);
    expect(puts[0].url).toBe('https://s3.example/up?sig=1');
    expect(puts[0].init?.method).toBe('PUT');
    expect(puts[0].init?.headers).toEqual({ 'content-type': 'text/plain', 'x-amz-checksum-sha256': 'abc' });
    expect(calls[1]).toMatchObject({ method: 'POST', path: '/v1/blobs/b1/complete' });
    expect(blob).toEqual({ id: 'b1', status: 'ready' } as never);
  });

  it('fails with upstream_failed and does not complete when storage refuses the PUT', async () => {
    const { t, calls, answers } = recording();
    answers.push(created);
    try {
      await uploadFile(t, async () => new Response('denied', { status: 403 }), file);
      throw new Error('expected a failure');
    } catch (err) {
      expect(isApiError(err) && err.code === 'upstream_failed').toBe(true);
    }
    expect(calls.map((c) => c.path)).toEqual(['/v1/blobs']);
  });
});

describe('socket in api mode', () => {
  const API: ApiConfig = { mode: 'api', hybrid: false, apiBaseUrl: '', wsBaseUrl: 'ws://localhost:5173' };

  function scripted() {
    const calls: string[] = [];
    const fetch: FetchLike = async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${input}`);
      return new Response(JSON.stringify({ error: { code: 'unauthenticated', message: 'm', requestId: 'r' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    return { calls, fetch };
  }

  it('asks POST /v1/ws-ticket for a ticket once chat is live', async () => {
    const { calls, fetch } = scripted();
    const runtime = createAppRuntime(API, null, { fetch });
    runtime.setCapabilities(['chat']);
    runtime.ws.connect();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toContain('POST /v1/ws-ticket');
    // A 401 for the ticket ends the attempt instead of retrying forever.
    expect(runtime.ws.state()).toBe('closed');
  });

  it('stays closed and asks for no ticket while chat is hidden', async () => {
    const { calls, fetch } = scripted();
    const runtime = createAppRuntime(API, null, { fetch });
    runtime.ws.connect();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([]);
    expect(runtime.ws.state()).toBe('closed');
  });
});
