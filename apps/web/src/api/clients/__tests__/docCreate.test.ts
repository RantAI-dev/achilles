import { describe, expect, it } from 'bun:test';
import type { Transport, TransportRequest } from '../../http';
import { createDocFromChat } from '../docCreate';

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
