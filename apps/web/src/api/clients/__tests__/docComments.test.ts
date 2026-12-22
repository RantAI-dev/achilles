import { describe, expect, it } from 'bun:test';
import type { Transport, TransportRequest } from '../../http';
import {
  createCommentThread,
  createThreadComment,
  deleteDocComment,
  editDocComment,
  getCommentThread,
  getDocComment,
  listCommentThreads,
  listMentionCandidates,
  listThreadComments,
  notifyDocMentions,
  setCommentThreadResolved,
} from '../docComments';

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

const sent = (requests: TransportRequest[]) => requests.map((r) => `${r.method} ${r.path}`);

describe('docs comments client', () => {
  it('calls each thread and comment route with escaped ids', async () => {
    const { transport, requests } = recordingTransport();

    await getCommentThread(transport, 'a/1', 't 1');
    await setCommentThreadResolved(transport, 'a', 't', true);
    await getDocComment(transport, 'a', 'c');
    await editDocComment(transport, 'a', 'c', { body: 'Sudah dicek' });
    await deleteDocComment(transport, 'a', 'c');

    expect(sent(requests)).toEqual([
      'GET /v1/docs/a%2F1/comment-threads/t%201',
      'PATCH /v1/docs/a/comment-threads/t',
      'GET /v1/docs/a/comments/c',
      'PATCH /v1/docs/a/comments/c',
      'DELETE /v1/docs/a/comments/c',
    ]);
    expect(requests[1]?.body).toEqual({ isResolved: true });
    expect(requests[3]?.body).toEqual({ body: 'Sudah dicek' });
  });

  it('adds only the query parts it was given', async () => {
    const { transport, requests } = recordingTransport();

    await listCommentThreads(transport, 'a');
    await listCommentThreads(transport, 'a', { status: 'all', limit: 100, cursor: 'x=1' });
    await listThreadComments(transport, 'a', 't', { cursor: null });
    await listThreadComments(transport, 'a', 't', { limit: 20 });
    await listMentionCandidates(transport, 'a', { q: '' });
    await listMentionCandidates(transport, 'a', { scope: 'document', q: 'Sari W', cursor: 'n' });

    expect(sent(requests)).toEqual([
      'GET /v1/docs/a/comment-threads',
      'GET /v1/docs/a/comment-threads?status=all&limit=100&cursor=x%3D1',
      'GET /v1/docs/a/comment-threads/t/comments',
      'GET /v1/docs/a/comment-threads/t/comments?limit=20',
      'GET /v1/docs/a/mention-candidates',
      'GET /v1/docs/a/mention-candidates?scope=document&q=Sari+W&cursor=n',
    ]);
  });

  it('sends the idempotency key on the two creates and on a body mention', async () => {
    const { transport, requests } = recordingTransport();
    const thread = { anchor: { start: 's', end: 'e' }, generation: 1, quotedText: 'q', body: 'b' };

    await createCommentThread(transport, 'a', thread, 'k1');
    await createThreadComment(transport, 'a', 't', { body: 'r', mentionUserIds: ['u'] }, 'k2');
    await notifyDocMentions(transport, 'a', ['u'], 'k3');
    await notifyDocMentions(transport, 'a', ['u']);

    expect(sent(requests)).toEqual([
      'POST /v1/docs/a/comment-threads',
      'POST /v1/docs/a/comment-threads/t/comments',
      'POST /v1/docs/a/mentions',
      'POST /v1/docs/a/mentions',
    ]);
    expect(requests.map((r) => r.headers)).toEqual([
      { 'Idempotency-Key': 'k1' },
      { 'Idempotency-Key': 'k2' },
      { 'Idempotency-Key': 'k3' },
      undefined,
    ]);
    expect(requests[2]?.body).toEqual({ userIds: ['u'] });
  });
});
