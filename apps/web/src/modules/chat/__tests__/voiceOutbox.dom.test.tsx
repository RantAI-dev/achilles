import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Message } from '../../../api/clients/chat';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsTransport } from '../../../api/ws';
import { resetAllStores } from '../../../store/resetRegistry';
import { OutgoingVoices } from '../OutgoingVoiceBubble';
import { discardFailedSends } from '../state/discardFailed';
import { createChatSync } from '../state/chatSync';
import type { MessageLog } from '../state/messageLog';
import { sendVoice, useVoiceOutbox } from '../state/voiceOutbox';

const transport: Transport = {
  async request<T>(req: TransportRequest): Promise<T> {
    if (req.path === '/v1/blobs') return { blob: { id: 'v-1' }, upload: { method: 'PUT', url: 'up', headers: [] } } as T;
    return { blob: { id: 'v-1' } } as T;
  },
};
const deps = { transport, external: async () => new Response(null) };
const take = () => ({ file: new File(['x'], 'Voice message 0.05.m4a', { type: 'audio/mp4' }), url: 'blob:x', seconds: 5, peaks: [1] });

const Outbox = ({ scope, shown = false }: { scope: string; shown?: boolean }) => (
  <OutgoingVoices items={useVoiceOutbox(scope, () => shown)} />
);

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('voice outbox', () => {
  it('shows the message in its own room only, until the timeline has it', async () => {
    let sent: (ok: unknown) => void = () => {};
    const { rerender } = render(<Outbox scope="c1" />);
    act(() => sendVoice('c1', { take: take(), deps, keepFailed: false, send: () => new Promise((r) => (sent = r)) }));
    expect(screen.getByRole('group', { name: 'Voice message, 0:05' })).toBeTruthy();
    rerender(<Outbox scope="c2" />);
    expectAbsent(screen.queryByTestId('outgoing-voice'));
    rerender(<Outbox scope="c1" shown />);
    await waitFor(() => expectAbsent(screen.queryByTestId('outgoing-voice')));
    await act(async () => sent({ id: 'm-1' }));
  });

  it('keeps a thread reply the server refused, and does not upload it again on retry', async () => {
    const answers = [null, { id: 'm-1' }];
    const blobs: string[] = [];
    render(<Outbox scope="t1" />);
    const send = async (blobId: string) => {
      blobs.push(blobId);
      return answers.shift();
    };
    act(() => sendVoice('t1', { take: take(), deps, keepFailed: true, send }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expectAbsent(screen.queryByTestId('outgoing-voice')));
    expect(blobs).toEqual(['v-1', 'v-1']);
  });

  it('sends nothing for the next person after a logout', async () => {
    const sends: string[] = [];
    act(() => sendVoice('c1', { take: take(), deps, keepFailed: false, send: async (id) => sends.push(id) }));
    act(() => resetAllStores());
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(sends).toEqual([]);
  });
});

describe('a voice reply in a thread that the server refuses', () => {
  const ws: WsTransport = {
    connect() {},
    disconnect() {},
    send() {},
    onFrame: () => () => {},
    onResync: () => () => {},
    state: () => 'idle',
  };

  it('is offered one way to try again, and one press sends it once', async () => {
    const qc = new QueryClient();
    const posts: string[] = [];
    let answer: 'refuse' | 'accept' = 'refuse';
    const chat: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method !== 'POST' || req.path !== '/v1/conversations/c1/messages') throw new Error(`unexpected ${req.path}`);
        posts.push(req.headers?.['Idempotency-Key'] ?? '');
        if (answer === 'refuse') throw new ApiError({ status: 403, code: 'permission_denied', message: 'no' });
        return {
          id: 'm-1', conversationId: 'c1', seq: 1, senderId: 'me', kind: 'text', body: '',
          attachments: [{ blobId: 'v-1', filename: 'Voice message 0.05.m4a', contentType: 'audio/mp4', sizeBytes: 1 }],
          createdAt: '2026-12-04T08:30:00.000Z', threadRootId: 'r1', replyCount: 0, lastReplyAt: null, reactions: [],
          pinnedAt: null, pinnedBy: null, mentionUserIds: [], hasMentionAll: false, buzzedAt: null, rev: 0,
        } as unknown as T;
      },
    };
    const sync = createChatSync({ transport: chat, ws, queryClient: qc, epoch: 1, selfUserId: 'me', retryDelaysMs: [] });
    const pending = () => qc.getQueryData<MessageLog>(chatKeys.messages(1, 'c1'))?.pending ?? [];

    render(<Outbox scope="c1:thread:r1" />);
    act(() =>
      sendVoice('c1:thread:r1', {
        take: take(),
        deps,
        keepFailed: true,
        send: (blobId) => sync.send('c1', '', [blobId], 'r1'),
        release: (blobId) => discardFailedSends(qc, 1, 'c1', blobId),
      })
    );
    const again = await screen.findByRole('button', { name: 'Try again' });
    // The room's timeline has no second message with a Retry of its own for the same sound.
    expect(pending()).toEqual([]);

    answer = 'accept';
    fireEvent.click(again);
    await waitFor(() => expectAbsent(screen.queryByTestId('outgoing-voice')));
    expect(posts).toHaveLength(2);
    expect(pending()).toEqual([]);
    const messages = qc.getQueryData<MessageLog>(chatKeys.messages(1, 'c1'))?.messages as Message[];
    expect(messages).toHaveLength(1);
  });
});
