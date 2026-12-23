import { describe, expect, it } from 'bun:test';
import { createFetchTransport, type Transport, type TransportRequest } from '../../http';
import { createDocFromChat, exportDocMarkdown } from '../docCreate';

function recordingTransport() {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return undefined as T;
    },
  };
  return { transport, requests };
}

describe('create a Doc from a chat client', () => {
  it('posts the title to the chat, with the id escaped', async () => {
    const { transport, requests } = recordingTransport();

    await createDocFromChat(transport, 'c/1', { title: 'Rencana peluncuran' });
    await createDocFromChat(transport, 'c', { title: 'Anggaran kuartal' }, 'kunci-1');

    expect(requests).toEqual([
      { method: 'POST', path: '/v1/conversations/c%2F1/docs', body: { title: 'Rencana peluncuran' }, headers: undefined },
      {
        method: 'POST',
        path: '/v1/conversations/c/docs',
        body: { title: 'Anggaran kuartal' },
        headers: { 'Idempotency-Key': 'kunci-1' },
      },
    ]);
  });
});

describe('export a Doc as Markdown client', () => {
  const transportAnswering = (answer: () => Response) =>
    createFetchTransport({ baseUrl: '', fetch: async (input) => (input === '/v1/docs/a%2F1/markdown' ? answer() : new Response(null, { status: 500 })) });

  it('answers the file as text, never parsed as JSON', async () => {
    const markdown = '# Rencana\n\n- tahap satu\n';
    const t = transportAnswering(() => new Response(markdown, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } }));

    expect(await exportDocMarkdown(t, 'a/1')).toBe(markdown);
  });

  it('keeps the error envelope of a refusal', async () => {
    const error = { code: 'payload_too_large', message: 'The document is too large.', requestId: 'r-1' };
    const t = transportAnswering(() => new Response(JSON.stringify({ error }), { status: 413 }));

    await expect(exportDocMarkdown(t, 'a/1')).rejects.toMatchObject({ status: 413, code: 'payload_too_large' });
  });
});
