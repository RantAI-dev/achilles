// W2-12 composer flow: pick a group from the picker, send, and see the sender-only hint for members
// who are not in the conversation. The group list comes through the same transport as the rest.
import { describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { Composer } from '../Composer';

const AT = '2026-12-04T08:30:00.000Z';
const ENGINEERS_ID = '0193b2c4-0000-7000-8000-00000000e001';

function makeConv(): Conversation {
  return {
    id: 'c1',
    kind: 'channel',
    name: 'Room c1',
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: AT,
    lastMessage: null,
    createdAt: AT,
    updatedAt: AT,
  };
}

function groupsHandler(req: TransportRequest): unknown {
  if (req.method === 'GET' && req.path.split('?')[0] === '/v1/user-groups') {
    return {
      data: [
        {
          id: ENGINEERS_ID,
          handle: 'engineer',
          name: 'Engineer',
          description: '',
          memberCount: 3,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      nextCursor: null,
    };
  }
  throw new Error(`unexpected ${req.method} ${req.path}`);
}

function runtimeFor(handler: (req: TransportRequest) => unknown): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      return (await handler(req)) as T;
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(null, { status: 200 }),
    },
    setActingUser() {},
    resetDemo() {},
  };
}

describe('W2-12: composer group mention flow', () => {
  it('sends the group id and shows how many members were not notified', async () => {
    cleanup();
    const sent: unknown[] = [];
    const onSend = (body: string, attachmentIds: string[], mentions?: unknown) => {
      sent.push({ body, attachmentIds, mentions });
      return Promise.resolve({
        id: 'm-1',
        groupMentionNotices: [{ groupId: ENGINEERS_ID, notInConversation: 2 }],
      });
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtimeFor(groupsHandler)}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <Composer conversation={makeConv()} onSend={onSend} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const user = userEvent.setup();
    const input = screen.getByLabelText('Message input');
    await user.type(input, '@eng');
    const option = await waitFor(() => screen.getByRole('option', { name: /engineer/ }));
    expect(option.textContent).toContain('3 members');
    await user.click(option);
    expect((input as HTMLInputElement).value).toBe('@engineer ');

    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(sent).toEqual([
      {
        body: '@engineer',
        attachmentIds: [],
        mentions: { mentionUserIds: [], hasMentionAll: false, mentionGroupIds: [ENGINEERS_ID] },
      },
    ]);
    const hint = await waitFor(() => screen.getByRole('status'));
    expect(hint.textContent).toBe(
      '2 members of @engineer are not in this chat and were not notified.'
    );
    expect(hint.getAttribute('data-chat-hint')).toBe('group-mention');
  });
});
