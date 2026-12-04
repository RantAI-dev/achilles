import { describe, expect, it } from 'bun:test';
import {
  getMessage,
  listPins,
  listReplies,
  pin,
  react,
  unpin,
  unreact,
} from '../../../api/clients/chatMessageActions';
import { sendMessage } from '../../../api/clients/chat';
import type { Transport, TransportRequest } from '../../../api/http';

function recording(): { t: Transport; calls: TransportRequest[] } {
  const calls: TransportRequest[] = [];
  return {
    calls,
    t: {
      async request<T>(req: TransportRequest): Promise<T> {
        calls.push(req);
        return {} as T;
      },
    },
  };
}

describe('chatMessageActions client', () => {
  it('encodes paths and query parameters for thread, reaction, and pin routes', async () => {
    const { t, calls } = recording();

    await getMessage(t, 'c1', 'm1');
    await listReplies(t, 'c1', 'm1', { afterSeq: 5, limit: 25 });
    await react(t, 'c1', 'm1', '❤️');
    await unreact(t, 'c1', 'm1', '👍');
    await pin(t, 'c1', 'm1');
    await unpin(t, 'c1', 'm1');
    await listPins(t, 'c1', { cursor: 'cur+1', limit: 10 });
    await sendMessage(t, 'c1', 'k-1', 'reply body', [], 'm1');

    expect(calls[0]).toMatchObject({ method: 'GET', path: '/v1/conversations/c1/messages/m1' });
    expect(calls[1]).toMatchObject({
      method: 'GET',
      path: '/v1/conversations/c1/messages/m1/replies?afterSeq=5&limit=25',
    });
    expect(calls[2]).toMatchObject({
      method: 'PUT',
      path: `/v1/conversations/c1/messages/m1/reactions/${encodeURIComponent('❤️')}`,
    });
    expect(calls[3]).toMatchObject({
      method: 'DELETE',
      path: `/v1/conversations/c1/messages/m1/reactions/${encodeURIComponent('👍')}`,
    });
    expect(calls[4]).toMatchObject({ method: 'PUT', path: '/v1/conversations/c1/messages/m1/pin' });
    expect(calls[5]).toMatchObject({ method: 'DELETE', path: '/v1/conversations/c1/messages/m1/pin' });
    expect(calls[6]).toMatchObject({
      method: 'GET',
      path: `/v1/conversations/c1/pins?cursor=${encodeURIComponent('cur+1')}&limit=10`,
    });
    expect(calls[7]).toMatchObject({
      method: 'POST',
      path: '/v1/conversations/c1/messages',
      headers: { 'Idempotency-Key': 'k-1' },
      body: { body: 'reply body', threadRootId: 'm1' },
    });
  });
});
