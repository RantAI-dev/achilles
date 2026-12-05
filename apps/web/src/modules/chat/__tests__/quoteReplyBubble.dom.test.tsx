import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Message, QuotedMessage } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import { MessageBubble } from '../MessageBubble';
import { PendingMessageBubble } from '../PendingMessageBubble';
import { QuoteBlock } from '../QuoteBlock';
import { RoomArchivedProvider } from '../ArchivedRoom';
import type { PendingMessage } from '../state/messageLog';
import { quotedSummaryFromMessage } from '../state/quoteReply';

const AT = '2026-12-04T08:30:00.000Z';

function makeMsg(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'c1',
    seq: 1,
    senderId: 'u-alice',
    kind: 'text',
    body: 'A reply of mine',
    attachments: [],
    createdAt: AT,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    mentionUserIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
    quotedMessage: null,
    ...over,
  };
}

function quoted(over: Partial<QuotedMessage> = {}): QuotedMessage {
  return {
    messageId: 'm-0',
    isAvailable: true,
    senderId: 'u-alice',
    senderDisplayName: 'Alice Chen',
    kind: 'text',
    snippet: 'The quoted text',
    attachmentKind: null,
    attachmentCount: 0,
    seq: 7,
    threadRootId: null,
    createdAt: AT,
    ...over,
  };
}

function makeRuntime(): RuntimeHandle {
  const transport: Transport = {
    async request<T>(_req: TransportRequest): Promise<T> {
      return { data: [], nextCursor: null } as T;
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

function renderBubble(message: Message, onQuotedClick?: (q: QuotedMessage) => void) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RuntimeProvider runtime={makeRuntime()}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <TooltipProvider>
            <RoomArchivedProvider archived={false}>
              <MessageBubble
                conversationId="c1"
                conversationKind="channel"
                message={message}
                isSelf={false}
                position="single"
                members={[]}
                timeZone="UTC"
                onQuotedClick={onQuotedClick}
              />
            </RoomArchivedProvider>
          </TooltipProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('the quote block on a bubble', () => {
  it('shows the quoted sender and snippet above the body as a clickable button', () => {
    const clicks: QuotedMessage[] = [];
    renderBubble(
      makeMsg('m-1', { quotedMessage: quoted() }),
      (q) => clicks.push(q)
    );

    const block = screen.getByTestId('quote-block');
    expect(block.textContent).toContain('Alice Chen');
    expect(block.textContent).toContain('The quoted text');
    expect(screen.getByTestId('message-bubble').textContent).toContain('A reply of mine');
    expect(block.getAttribute('data-available')).toBe('true');

    fireEvent.click(block);
    expect(clicks).toHaveLength(1);
    expect(clicks[0].messageId).toBe('m-0');
  });

  it('shows "Message unavailable" without a click for an unavailable quote', () => {
    renderBubble(makeMsg('m-1', { quotedMessage: quoted({ isAvailable: false }) }));

    const block = screen.getByTestId('quote-block');
    expect(block.textContent).toContain('Message unavailable');
    expect(block.getAttribute('data-available')).toBe('false');
    expect(block.tagName).toBe('DIV');
    expect(() => screen.getByTitle('Jump to quoted message')).toThrow();
  });

  it('marks a card quote with an icon and keeps the snippet to two lines', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <QuoteBlock quoted={quoted({ kind: 'card', snippet: 'Poll: lunch?' })} onJump={() => {}} />
      </QueryClientProvider>
    );
    const block = screen.getByTestId('quote-block');
    expect(block.textContent).toContain('Poll: lunch?');
    expect(block.querySelector('.line-clamp-2')).not.toBeNull();
    expect(block.querySelector('svg')).not.toBeNull();
  });
});

describe('the quote block on a pending bubble', () => {
  it('builds its quote from the target message and keeps it through a failure', () => {
    const pending: PendingMessage = {
      key: 'k-1',
      body: 'A reply of mine',
      attachmentIds: [],
      replyToMessageId: 'm-0',
      quoted: quoted(),
      status: 'failed',
      retryable: true,
    };
    render(
      <PendingMessageBubble
        conversationId="c1"
        pending={pending}
        onRetry={() => {}}
        nameOf={(id) => (id === 'u-alice' ? 'Alice Chen' : 'Someone')}
        onQuotedClick={() => {}}
      />
    );

    const block = screen.getByTestId('quote-block');
    expect(block.textContent).toContain('Alice Chen');
    expect(block.textContent).toContain('The quoted text');
    expect(screen.getByText('Failed to send')).toBeTruthy();
  });

  it('shows "Message unavailable" when the target was not in any cache at send time', () => {
    const pending: PendingMessage = {
      key: 'k-1',
      body: 'A reply of mine',
      attachmentIds: [],
      replyToMessageId: 'm-gone',
      quoted: quotedSummaryFromMessage(null),
      status: 'sending',
      retryable: true,
    };
    render(<PendingMessageBubble conversationId="c1" pending={pending} onRetry={() => {}} />);
    expect(screen.getByTestId('quote-block').textContent).toContain('Message unavailable');
  });
});
