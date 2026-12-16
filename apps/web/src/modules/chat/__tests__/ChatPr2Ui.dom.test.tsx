import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { ChatModule } from '../ChatModule';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { formatConversationPreview } from '../chatHelpers';
import { ConversationHeader } from '../ConversationHeader';
import { MessageBubble } from '../MessageBubble';
import { MessageList } from '../MessageList';
import { PinnedPanel } from '../PinnedPanel';
import { QUICK_REACTIONS, REACTION_SET } from '../reactionSet';
import { ReactionBar } from '../ReactionBar';
import { ReactionPicker } from '../ReactionPicker';
import { chatNav } from '../state/chatNav';
import { ChatSyncProvider } from '../state/useChat';
import { ThreadPanel } from '../ThreadPanel';
import { ThreadSummary } from '../ThreadSummary';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const FORMER_ID = '0193b2c4-0000-7000-8000-000000009999';

function makeProfile(id: string, name: string): UserProfile {
  return {
    id,
    name,
    initials: name.slice(0, 2).toUpperCase(),
    role: 'Member',
    departmentId: 'd1',
    departmentName: 'Product',
    email: `${name.toLowerCase().replace(/\s+/g, '.')}@rantai.test`,
    orgRole: 'member',
    workingHours: '09:00 - 18:00',
    timezone: 'UTC',
    status: 'available',
    avatarColor: '#3A5A8C',
  };
}

function makeMsg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: 'c-1',
    seq,
    senderId: JORDAN_ID,
    kind: 'text',
    body: `Message ${seq}`,
    attachments: [],
    createdAt: `2026-12-04T09:${String(seq).padStart(2, '0')}:00.000Z`,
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
    ...over,
  };
}

function makeConv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-04T09:00:00.000Z';
  return {
    id: 'c-1',
    kind: 'channel',
    name: 'Product Team',
    description: 'Team chat',
    peer: null,
    hasExternalGuests: false,
    memberCount: 3,
    lastSeq: 4,
    lastReadSeq: 4,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

function makeRuntime(): RuntimeHandle {
  const transport = {
    async request<T>(): Promise<T> {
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

const MEMBERS: Member[] = [
  { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
];

const USERS_BY_ID = new Map<string, UserProfile>([
  [ALEX_ID, makeProfile(ALEX_ID, 'Alex Morgan')],
  [JORDAN_ID, makeProfile(JORDAN_ID, 'Jordan Lee')],
]);

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((r) => setTimeout(r, 20));
});

describe('ReactionBar', () => {
  it('highlights chips containing selfUserId, formats tooltip with Former member fallback, and toggles on click', async () => {
    const user = userEvent.setup();
    const calls: Array<{ emoji: string; reacted: boolean }> = [];
    const nameOf = (id: string) => (id === ALEX_ID ? 'Alex Morgan' : id === JORDAN_ID ? 'Jordan Lee' : 'Former member');

    render(
      <TooltipProvider>
        <ReactionBar
          reactions={[
            { emoji: '👍', count: 2, userIds: [ALEX_ID, FORMER_ID] },
            { emoji: '🎉', count: 1, userIds: [JORDAN_ID] },
          ]}
          selfUserId={ALEX_ID}
          nameOf={nameOf}
          onToggle={(emoji, reacted) => calls.push({ emoji, reacted })}
        />
      </TooltipProvider>
    );

    const thumbs = screen.getByRole('button', { name: /👍 2, Alex Morgan, Former member/ });
    const party = screen.getByRole('button', { name: /🎉 1, Jordan Lee/ });

    expect(thumbs.getAttribute('aria-pressed')).toBe('true');
    expect(party.getAttribute('aria-pressed')).toBe('false');

    await user.click(thumbs);
    await user.click(party);

    expect(calls).toEqual([
      { emoji: '👍', reacted: true },
      { emoji: '🎉', reacted: false },
    ]);
  });
});

describe('ReactionPicker', () => {
  it('renders QUICK_REACTIONS first then REACTION_SET grid, is keyboard reachable, and selects an emoji', async () => {
    const user = userEvent.setup();
    const selected: string[] = [];

    render(
      <TooltipProvider>
        <ReactionPicker onSelect={(emoji) => selected.push(emoji)} />
      </TooltipProvider>
    );

    const trigger = screen.getByRole('button', { name: 'React' });
    trigger.focus();
    await user.keyboard('{Enter}');

    const quickGroup = await screen.findByRole('group', { name: 'Quick reactions' });
    const allGroup = screen.getByRole('group', { name: 'All reactions' });

    expect(within(quickGroup).getAllByRole('button')).toHaveLength(QUICK_REACTIONS.length);
    expect(within(allGroup).getAllByRole('button')).toHaveLength(REACTION_SET.length);

    const rocketBtn = within(allGroup).getByRole('button', { name: '🚀' });
    rocketBtn.focus();
    await user.keyboard('{Enter}');

    expect(selected).toEqual(['🚀']);
    await waitFor(() => expect(screen.queryByRole('group', { name: 'All reactions' })).toBeNull());
  });
});

describe('ThreadSummary & ThreadPanel', () => {
  it('renders reply count and time and opens the thread on click', async () => {
    const user = userEvent.setup();
    let opened = 0;

    const { rerender } = render(
      <ThreadSummary
        replyCount={0}
        lastReplyAt={null}
        timeZone="UTC"
        onOpen={() => {
          opened += 1;
        }}
      />
    );
    expect(screen.queryByRole('button')).toBeNull();

    rerender(
      <ThreadSummary
        replyCount={3}
        // Today in UTC: the list shows a bare time only for the current day, so a fixed date breaks the next day.
        lastReplyAt={`${new Date().toISOString().slice(0, 10)}T09:15:00.000Z`}
        timeZone="UTC"
        onOpen={() => {
          opened += 1;
        }}
      />
    );

    const btn = screen.getByRole('button', { name: /3 replies/ });
    expect(btn.textContent).toContain('09:15');
    await user.click(btn);
    expect(opened).toBe(1);
  });

  it('ThreadPanel shows root, replies, composer slot, and closes on Back and Escape', async () => {
    const user = userEvent.setup();
    let closes = 0;
    const root = makeMsg(1, { replyCount: 1, lastReplyAt: '2026-12-04T09:05:00.000Z', body: 'Root topic' });
    const reply = makeMsg(2, { threadRootId: root.id, senderId: ALEX_ID, body: 'Thread reply' });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <ThreadPanel
                conversationId="c-1"
                conversationKind="channel"
                root={root}
                replies={[reply]}
                loading={false}
                hasOlder={false}
                onLoadOlder={() => {}}
                onClose={() => {
                  closes += 1;
                }}
                members={MEMBERS}
                usersById={USERS_BY_ID}
                currentUser={makeProfile(ALEX_ID, 'Alex Morgan')}
                isGuest={false}
                renderComposer={(rootId) => <input aria-label={`Thread composer ${rootId}`} />}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expect(screen.getByText('Root topic')).toBeTruthy();
    expect(screen.getByText('Thread reply')).toBeTruthy();
    expect(screen.getByLabelText(`Thread composer ${root.id}`)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(closes).toBe(1);

    fireEvent.keyDown(screen.getByRole('complementary', { name: 'Thread' }), { key: 'Escape' });
    expect(closes).toBe(2);
  });

  it('Escape closes ThreadPanel before closing the room inside ChatModule', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/chat', search: '' }}>
            <ChatSyncProvider selfUserId={ALEX_ID}>
              <div className="flex h-screen">
                <ChatSidebarSection />
                <div className="flex-1">
                  <ChatModule />
                </div>
              </div>
            </ChatSyncProvider>
          </SessionGate>
        </TooltipProvider>
      </QueryClientProvider>
    );

    const conv = await screen.findByRole('button', { name: /Product Team/ });
    await user.click(conv);
    await screen.findByRole('heading', { level: 1, name: 'Product Team' });

    const replyBtns = await screen.findAllByLabelText('Reply in thread');
    await user.click(replyBtns[0]);
    expect(await screen.findByRole('complementary', { name: 'Thread' })).toBeTruthy();

    // First Esc closes the thread panel, keeping the conversation open.
    fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Thread' })).toBeNull());
    expect(chatNav.getSnapshot().activeConversationId).not.toBeNull();

    // Second Esc closes the room.
    fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Escape' });
    expect(await screen.findByText('Select a conversation')).toBeTruthy();
  });
});

describe('PinnedPanel, pins, guests, and list preview', () => {
  it('PinnedPanel renders empty/loading states, pinned list newest first with Pinned by X, and calls onJump on click', async () => {
    const user = userEvent.setup();
    const jumped: string[] = [];
    const pin1 = makeMsg(1, {
      body: 'Older pinned note',
      pinnedAt: '2026-12-04T09:10:00.000Z',
      pinnedBy: ALEX_ID,
    });
    const pin2 = makeMsg(2, {
      body: 'Newest pinned note',
      pinnedAt: '2026-12-04T09:20:00.000Z',
      pinnedBy: FORMER_ID,
    });

    const { rerender } = render(
      <TooltipProvider>
        <PinnedPanel
          pins={[]}
          loading
          onJump={(id) => jumped.push(id)}
          onClose={() => {}}
          members={MEMBERS}
          usersById={USERS_BY_ID}
          timeZone="UTC"
        />
      </TooltipProvider>
    );
    expect(screen.getByText('Loading pinned messages…')).toBeTruthy();

    rerender(
      <TooltipProvider>
        <PinnedPanel
          pins={[]}
          loading={false}
          onJump={(id) => jumped.push(id)}
          onClose={() => {}}
          members={MEMBERS}
          usersById={USERS_BY_ID}
          timeZone="UTC"
        />
      </TooltipProvider>
    );
    expect(screen.getByText('No pinned messages')).toBeTruthy();

    let retried = 0;
    rerender(
      <TooltipProvider>
        <PinnedPanel
          pins={[]}
          loading={false}
          failed
          onRetry={() => retried++}
          onJump={(id) => jumped.push(id)}
          onClose={() => {}}
          members={MEMBERS}
          usersById={USERS_BY_ID}
          timeZone="UTC"
        />
      </TooltipProvider>
    );
    // A failed load must not read as an empty room.
    expect(screen.queryByText('No pinned messages')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retried).toBe(1);

    rerender(
      <TooltipProvider>
        <PinnedPanel
          pins={[pin2, pin1]}
          loading={false}
          onJump={(id) => jumped.push(id)}
          onClose={() => {}}
          members={MEMBERS}
          usersById={USERS_BY_ID}
          timeZone="UTC"
        />
      </TooltipProvider>
    );

    expect(screen.getByText('Pinned by Former member')).toBeTruthy();
    expect(screen.getByText('Pinned by Alex Morgan')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Newest pinned note/ }));
    expect(jumped).toEqual([pin2.id]);
  });

  it('hides the pin button for guests on MessageBubble and renders Pinned by X on pinned bubbles', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const pinnedMsg = makeMsg(1, {
      body: 'Important announcement',
      pinnedAt: '2026-12-04T09:15:00.000Z',
      pinnedBy: ALEX_ID,
    });

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageBubble
                conversationId="c-1"
                conversationKind="channel"
                message={pinnedMsg}
                isSelf={false}
                position="single"
                members={MEMBERS}
                timeZone="UTC"
                selfUserId={JORDAN_ID}
                canPin={false}
                nameOf={(id) => (id === ALEX_ID ? 'Alex Morgan' : 'Former member')}
                onOpenThread={() => {}}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expect(screen.getByLabelText('React')).toBeTruthy();
    expect(screen.getByLabelText('Reply in thread')).toBeTruthy();
    expect(screen.queryByLabelText('Pin message')).toBeNull();
    expect(screen.queryByLabelText('Unpin message')).toBeNull();
    expect(screen.getByText('Pinned by Alex Morgan')).toBeTruthy();

    rerender(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageBubble
                conversationId="c-1"
                conversationKind="channel"
                message={pinnedMsg}
                isSelf={false}
                position="single"
                members={MEMBERS}
                timeZone="UTC"
                selfUserId={JORDAN_ID}
                canPin
                nameOf={(id) => (id === ALEX_ID ? 'Alex Morgan' : 'Former member')}
                onOpenThread={() => {}}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expect(screen.getByLabelText('Unpin message')).toBeTruthy();
  });

  it('MessageList hides replies from the main timeline and keeps sender runs intact', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root1 = makeMsg(1, { senderId: ALEX_ID, body: 'First top level', replyCount: 1 });
    const reply = makeMsg(2, { senderId: JORDAN_ID, body: 'Hidden reply', threadRootId: root1.id });
    const root2 = makeMsg(3, { senderId: ALEX_ID, body: 'Second top level' });

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageList
                conversationId="c-1"
                conversationKind="channel"
                log={{ messages: [root1, reply, root2], loadedSeq: 3, olderCursor: null, hasOlder: false, pending: [], loaded: true }}
                isLoading={false}
                isError={false}
                members={MEMBERS}
                usersById={USERS_BY_ID}
                currentUser={makeProfile(ALEX_ID, 'Alex Morgan')}
                loadingOlder={false}
                onLoadOlder={() => {}}
                onRetry={() => {}}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expect(screen.getByText('First top level')).toBeTruthy();
    expect(screen.getByText('Second top level')).toBeTruthy();
    expect(screen.queryByText('Hidden reply')).toBeNull();

    const bubbles = screen.getAllByTestId('message-bubble');
    expect(bubbles.map((b) => b.getAttribute('data-position'))).toEqual(['first', 'last']);
  });

  it('ConversationHeader shows pin count and ChatSidebar preview prefixes In thread when threadRootId is set', async () => {
    const user = userEvent.setup();
    let toggled = 0;

    render(
      <TooltipProvider>
        <ConversationHeader
          conversation={makeConv()}
          memberCount={3}
                    usersById={USERS_BY_ID}
          onBack={() => {}}
          onOpenGroupInfo={() => {}}
          pinnedCount={4}
          pinsOpen={false}
          onTogglePins={() => {
            toggled += 1;
          }}
        />
      </TooltipProvider>
    );

    const pinBtn = screen.getByRole('button', { name: 'Pinned messages (4)' });
    await user.click(pinBtn);
    expect(toggled).toBe(1);

    const conv = makeConv({
      lastMessage: {
        id: 'm1',
        seq: 4,
        senderId: JORDAN_ID,
        senderDisplayName: 'Jordan Lee',
        body: 'Sounds good to me',
        attachmentCount: 0,
        createdAt: '2026-12-04T09:15:00.000Z',
        threadRootId: 'root-1',
        kind: 'text',
      },
    });
    expect(formatConversationPreview(conv, ALEX_ID)).toBe('In thread: Jordan Lee: Sounds good to me');
  });
});
