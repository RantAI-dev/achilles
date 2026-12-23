import { describe, expect, test } from 'bun:test';
import { issueDocumentTicket, readDocumentState } from '../clients/docSync';
import { ApiError } from '../errors';
import { createFetchTransport } from '../http';

const BYTES = Uint8Array.of(1, 2, 0, 250);

function setup(respond: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  let unauthorized = 0;
  const transport = createFetchTransport({
    baseUrl: 'https://api.example.com',
    onUnauthorized: () => (unauthorized += 1),
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      init.signal?.throwIfAborted();
      return respond();
    },
  });
  return { transport, calls, unauthorized: () => unauthorized };
}

const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: 'm', requestId: 'req-1' } }, { status, headers });

const stateResponse = () =>
  new Response(BYTES, {
    headers: { 'Content-Type': 'application/octet-stream', 'Achilles-Crdt-Generation': '7' },
  });

const failure = async (promise: Promise<unknown>): Promise<ApiError> => {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
};

describe('bytes with headers', () => {
  test('answers the bytes and the headers', async () => {
    const { transport, calls } = setup(stateResponse);
    const answer = await transport.request<{ bytes: Uint8Array; headers: Headers }>({
      method: 'GET',
      path: '/v1/crdt/a/state',
      responseType: 'bytesWithHeaders',
    });
    expect(answer.bytes).toEqual(BYTES);
    expect(answer.headers.get('Achilles-Crdt-Generation')).toBe('7');
    expect(new Headers(calls[0].init.headers).get('Accept')).toContain('application/octet-stream');
  });

  test('keeps the error envelope', async () => {
    const { transport } = setup(() => refusal(503, 'unavailable', { 'Retry-After': '12' }));
    const error = await failure(transport.request({ method: 'GET', path: '/v1/crdt/a/state', responseType: 'bytesWithHeaders' }));
    expect([error.status, error.code, error.retryAfterSeconds]).toEqual([503, 'unavailable', 12]);
  });
});

describe('a 401 that keeps the page', () => {
  test('rejects with the error and leaves the one sign-out call for later', async () => {
    const { transport, unauthorized } = setup(() => refusal(401, 'unauthenticated'));
    const error = await failure(transport.request({ method: 'GET', path: '/v1/things', keepPageOnUnauthorized: true }));
    expect([error.status, error.code]).toEqual([401, 'unauthenticated']);
    expect(unauthorized()).toBe(0);
    await failure(transport.request({ method: 'GET', path: '/v1/things' }));
    expect(unauthorized()).toBe(1);
  });
});

describe('the document calls', () => {
  const signal = () => new AbortController().signal;

  test('the state is read with its generation', async () => {
    const { transport, calls } = setup(stateResponse);
    const abort = signal();
    expect(await readDocumentState(transport, 'asset-1', abort)).toEqual({ generation: 7, update: BYTES });
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([['GET', 'https://api.example.com/v1/crdt/asset-1/state']]);
    expect(calls[0].init.signal).toBe(abort);
  });

  test('a ticket is asked for the one document', async () => {
    const { transport, calls } = setup(() => Response.json({ ticket: 't-1', expiresAt: '2026-12-23T08:30:30.000Z' }, { status: 201 }));
    const abort = signal();
    expect(await issueDocumentTicket(transport, 'asset-1', abort)).toBe('t-1');
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([['POST', 'https://api.example.com/v1/crdt/asset-1/ws-ticket']]);
    expect(calls[0].init.signal).toBe(abort);
  });

  test.each([
    ['the state', readDocumentState],
    ['a ticket', issueDocumentTicket],
  ])('a 401 for %s does not leave the page', async (_name, call) => {
    const { transport, unauthorized } = setup(() => refusal(401, 'unauthenticated'));
    const error = await failure(call(transport, 'asset-1', signal()));
    expect(error.status).toBe(401);
    expect(unauthorized()).toBe(0);
  });

  test.each([
    ['the state', readDocumentState],
    ['a ticket', issueDocumentTicket],
  ])('a refusal of %s keeps its status', async (_name, call) => {
    const { transport } = setup(() => refusal(404, 'not_found'));
    expect((await failure(call(transport, 'asset-1', signal()))).status).toBe(404);
  });
});
