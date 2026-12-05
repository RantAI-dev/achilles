import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import { Composer } from '../Composer';
import { MessageBubble } from '../MessageBubble';
import { ThreadPanel } from '../ThreadPanel';
import { quoteReplyTargetFor, type QuoteReplyTarget } from '../state/quoteReply';
import { RoomArchivedProvider } from '../ArchivedRoom';
import type { UserProfile } from '../../../types/achilles';

const AT = '2026-12-04T08:30:00.000Z';

function makeMsg(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'c1',
    seq: 1,
    senderId: 'u-alice',
    kind: 'text',
    body: 'Original thought',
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

function makeConv(): Conversation {
  return {
    id: 'c1',
    kind: 'channel',
    name: 'Room 1',
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    lastMessageAt: AT,
    lastMessage: null,
    createdAt: AT,
    updatedAt: AT,
  };
}

function makeProfile(id: string, name: string): UserProfile {
  return {
    id,
    name,
    initials: name.slice(0, 2).toUpperCase(),
    role: 'Member',
    departmentId: 'd1',
    departmentName: 'Product',
    email: `${name.toLowerCase()}@rantai.test`,
    orgRole: 'member',
    workingHours: '09:00 - 18:00',
    timezone: 'UTC',
    status: 'available',
    avatarColor: '#3A5A8C',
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

const NAME_OF = (id: string) => (id === 'u-alice' ? 'Alice Chen' : 'Jordan Lee');

// One client, runtime and conversation for every render: a fresh one per render re-keys the
// providers and the thread panel loops, which is what hung this file before.
const sharedQueryClient = new QueryClient();
const sharedRuntime = makeRuntime();
const sharedConv = makeConv();
const sharedUsers = new Map<string, UserProfile>();
const sharedMembers: Member[] = [];

/** Wires ThreadPanel with a root and a reply the way RoomSidePanel does, one reply bar per thread. */
function makeThreadComposerHarness() {
  let closedCount = 0;
  // Built once per harness, not per render: fresh objects on every setTarget re-render made the
  // thread panel loop (the 9 GB run).
  const queryClient = new QueryClient();
  const runtime = makeRuntime();
  const conv = makeConv();
  const self = makeProfile('u-self', 'Self User');
  const root = makeMsg('m-root');
  const replies = [makeMsg('m-r1', { seq: 2, id: 'm-r1', threadRootId: 'm-root', body: 'a thread reply' })];
  const usersById = new Map<string, UserProfile>();
  function ThreadHarness() {
    const [target, setTarget] = useState<QuoteReplyTarget | null>(null);
    return (
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <TooltipProvider>
              <RoomArchivedProvider archived={false}>
                <ThreadPanel
                  conversationId="c1"
                  conversationKind="channel"
                  root={root}
                  replies={replies}
                  loading={false}
                  hasOlder={false}
                  onLoadOlder={() => {}}
                  onClose={() => {
                    closedCount += 1;
                  }}
                  members={sharedMembers}
                  usersById={usersById}
                  currentUser={self}
                  isGuest={false}
                  onQuoteReply={(m) => setTarget(quoteReplyTargetFor(m, NAME_OF))}
                  renderComposer={() => (
                    <Composer
                      conversation={conv}
                      threadRootId="m-root"
                      replyTarget={target}
                      onCancelReply={() => setTarget(null)}
                      onSend={() => Promise.resolve(null)}
                      placeholder="Reply in thread..."
                    />
                  )}
                />
              </RoomArchivedProvider>
            </TooltipProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }
  return { ThreadHarness, closed: () => closedCount };
}

/** Wires the bubble and composer the way ChatModule does: one reply bar per room. */
function ReplyHarness({ message }: { message: Message }) {
  const [target, setTarget] = useState<QuoteReplyTarget | null>(null);
  return (
    <QueryClientProvider client={sharedQueryClient}>
      <RuntimeProvider runtime={sharedRuntime}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <TooltipProvider>
            <RoomArchivedProvider archived={false}>
              <MessageBubble
                conversationId="c1"
                conversationKind="channel"
                message={message}
                isSelf={false}
                position="single"
                members={sharedMembers}
                timeZone="UTC"
                nameOf={NAME_OF}
                onOpenThread={() => {}}
                onQuoteReply={(m) => setTarget(quoteReplyTargetFor(m, NAME_OF))}
              />
              <Composer
                conversation={sharedConv}
                replyTarget={target}
                onCancelReply={() => setTarget(null)}
                onSend={() => Promise.resolve(null)}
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

describe('the quote reply bar', () => {
  it('shows "Reply to {name}" and the snippet, and the close button cancels it', async () => {
    const user = userEvent.setup();
    render(<ReplyHarness message={makeMsg('m-1')} />);

    fireEvent.click(screen.getByLabelText('Reply', { exact: true }));

    const bar = await screen.findByTestId('quote-reply-bar');
    expect(bar.textContent).toContain('Reply to Alice Chen');
    expect(bar.textContent).toContain('Original thought');
    expect(screen.getByLabelText('Message input')).toBeTruthy();

    await user.click(screen.getByLabelText('Cancel reply'));
    expect(screen.queryByTestId('quote-reply-bar') === null).toBe(true);
  });

  it('opens from the hover Reply button with the body snippet and focuses the input', async () => {
    const user = userEvent.setup();
    render(<ReplyHarness message={makeMsg('m-1')} />);

    await user.click(screen.getByLabelText('Reply', { exact: true }));

    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement === screen.getByLabelText('Message input')).toBe(true);
    });
  });

  it('opens from the context menu on right-click and offers Reply in thread and Copy text', async () => {
    render(<ReplyHarness message={makeMsg('m-1')} />);

    fireEvent.contextMenu(screen.getByTestId('message-bubble'));
    const menu = await screen.findByRole('menu');
    expect(Array.from(menu.querySelectorAll('span')).map((s) => s.textContent)).toEqual([
      'Reply',
      'Reply in thread',
      'Copy text',
    ]);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Reply' }));
    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();
    expect(screen.queryByRole('menu') === null).toBe(true);
  });

  it('opens from the context menu with Shift+F10 while focus is inside the message row', async () => {
    render(<ReplyHarness message={makeMsg('m-1')} />);

    const bubble = screen.getByTestId('message-bubble');
    bubble.focus();
    fireEvent.keyDown(bubble, { key: 'F10', shiftKey: true });
    expect(await screen.findByRole('menu')).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Reply' }));
    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();
  });

  it('builds the snippet from attachments when the body is blank', async () => {
    const fileMsg = makeMsg('m-2', {
      body: '',
      attachments: [{ blobId: 'b-1', contentType: 'text/plain', filename: 'notes.txt', sizeBytes: 3 }],
    });
    render(<ReplyHarness message={fileMsg} />);

    fireEvent.click(screen.getByLabelText('Reply', { exact: true }));

    const bar = await screen.findByTestId('quote-reply-bar');
    expect(bar.textContent).toContain('Sent a file: notes.txt');
  });
});

describe('Esc cancels the reply before it closes the thread panel', () => {
  it('cancels the bar on Esc and keeps the panel open; the next Esc closes the panel', async () => {
    const user = userEvent.setup();
    const onClose = () => {};

    let setBarTarget: ((t: QuoteReplyTarget | null) => void) | null = null;
    let closedCount = 0;

    // Built once, outside the render, so re-renders keep the same props.
    const escRoot = makeMsg('m-root');
    const escReplies = [makeMsg('m-r1', { seq: 2, id: 'm-r1', threadRootId: 'm-root' })];
    const escSelf = makeProfile('u-self', 'Self User');
    function ThreadHarness() {
      const [target, setTarget] = useState<QuoteReplyTarget | null>(null);
      setBarTarget = setTarget;
      return (
        <QueryClientProvider client={sharedQueryClient}>
          <RuntimeProvider runtime={sharedRuntime}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <TooltipProvider>
                <RoomArchivedProvider archived={false}>
                  <ThreadPanel
                    conversationId="c1"
                    conversationKind="channel"
                    root={escRoot}
                    replies={escReplies}
                    loading={false}
                    hasOlder={false}
                    onLoadOlder={() => {}}
                    onClose={() => {
                      closedCount += 1;
                    }}
                    members={sharedMembers}
                    usersById={sharedUsers}
                    currentUser={escSelf}
                    isGuest={false}
                    onQuoteReply={(m) => setTarget(quoteReplyTargetFor(m, NAME_OF))}
                    renderComposer={() => (
                      <Composer
                        conversation={sharedConv}
                        threadRootId="m-root"
                        replyTarget={target}
                        onCancelReply={() => setTarget(null)}
                        onSend={() => Promise.resolve(null)}
                        placeholder="Reply in thread..."
                      />
                    )}
                  />
                </RoomArchivedProvider>
              </TooltipProvider>
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );
    }
    void onClose;
    render(<ThreadHarness />);

    // Open the reply bar from the root message's hover Reply button (the reply row has one too).
    fireEvent.click(screen.getAllByLabelText('Reply', { exact: true })[0]);
    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();

    const input = screen.getByLabelText('Thread reply input');
    await user.click(input);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('quote-reply-bar') === null).toBe(true);
    expect(closedCount).toBe(0);

    // With no bar, Esc behaves as today: the panel closes.
    await user.click(input);
    await user.keyboard('{Escape}');
    expect(closedCount).toBe(1);
  });

  it('does not open the Reply offer on system messages', () => {
    render(
      <ReplyHarness message={makeMsg('m-sys', { kind: 'system', body: 'Alice joined' })} />
    );
    expect(screen.queryByLabelText('Reply', { exact: true }) === null).toBe(true);
    expect(screen.queryByLabelText('Reply in thread') === null).toBe(true);
  });

  it('focuses the input again when Reply is chosen while a bar is already open', async () => {
    const user = userEvent.setup();
    const { ThreadHarness } = makeThreadComposerHarness();
    render(<ThreadHarness />);

    await user.click(screen.getAllByLabelText('Reply', { exact: true })[0]);
    const input = screen.getByLabelText('Thread reply input');
    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();
    await waitFor(() => expect(document.activeElement === input).toBe(true));

    // A second Reply choice swaps the target and must hand the keyboard back to the input.
    await user.click(screen.getAllByLabelText('Reply', { exact: true })[1]);
    await waitFor(() => {
      expect(document.activeElement === screen.getByLabelText('Thread reply input')).toBe(true);
    });
    expect(screen.getByTestId('quote-reply-bar').textContent).toContain('a thread reply');
  });

  it('cancels the reply when Esc lands on the bar while its close button is focused', async () => {
    const { ThreadHarness, closed } = makeThreadComposerHarness();
    render(<ThreadHarness />);

    fireEvent.click(screen.getAllByLabelText('Reply', { exact: true })[0]);
    expect(await screen.findByTestId('quote-reply-bar')).toBeTruthy();

    // Tab reaches the bar's close button; Esc there cancels the reply, not the panel.
    fireEvent.keyDown(screen.getByLabelText('Cancel reply'), { key: 'Escape' });

    expect(screen.queryByTestId('quote-reply-bar') === null).toBe(true);
    expect(closed()).toBe(0);
  });
});
