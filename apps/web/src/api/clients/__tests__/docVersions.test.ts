import { describe, expect, test } from 'bun:test';
import { ApiError } from '../../errors';
import { createFetchTransport } from '../../http';
import { listDocumentVersions, readVersionState, restoreVersion } from '../docVersions';

function stub(answer: () => Response) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    sent.push({ url, init });
    return answer();
  };
  return { sent, transport: createFetchTransport({ fetch, baseUrl: '' }) };
}

describe('document versions client', () => {
  test('the content of a version comes back as its bytes, and the request asks for them', async () => {
    // Not JSON and not UTF-8, so a parsed or decoded answer cannot equal it.
    const bytes = [0, 0, 255, 128, 123];
    const { sent, transport } = stub(() => new Response(Uint8Array.from(bytes), { status: 200 }));
    const state = await readVersionState(transport, 'a b', 'v1');
    expect(state).toBeInstanceOf(Uint8Array);
    expect([...state]).toEqual(bytes);
    expect(sent[0].url).toBe('/v1/crdt/a%20b/versions/v1/state');
    expect(new Headers(sent[0].init.headers).get('accept')).toBe('application/octet-stream, application/json');
  });

  test('a refused read of bytes is the same ApiError as any other', async () => {
    const error = { code: 'not_found', message: 'Not found.', requestId: 'req-7' };
    const { transport } = stub(() => Response.json({ error }, { status: 404 }));
    const failed = await readVersionState(transport, 'doc', 'v1').catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed).toMatchObject({ status: 404, code: 'not_found', requestId: 'req-7' });
  });

  test('the list pages by cursor and a restore names the generation', async () => {
    const { sent, transport } = stub(() => Response.json({ data: [], nextCursor: null, generation: 3 }));
    await listDocumentVersions(transport, 'doc');
    await listDocumentVersions(transport, 'doc', { limit: 50, cursor: 'a+b' });
    await restoreVersion(transport, 'doc', 'v1', 3);
    expect(sent.map((s) => [s.init.method, s.url])).toEqual([
      ['GET', '/v1/crdt/doc/versions'],
      ['GET', '/v1/crdt/doc/versions?limit=50&cursor=a%2Bb'],
      ['POST', '/v1/crdt/doc/versions/v1/restore'],
    ]);
    expect(new Headers(sent[0].init.headers).get('accept')).toBe('application/json');
    expect(sent[2].init.body).toBe('{"expectedGeneration":3}');
  });
});
