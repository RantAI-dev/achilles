import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Member } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { CardMessage } from '../CardMessage';
import { Composer } from '../Composer';
import { ConversationHeader } from '../ConversationHeader';
import { BUBBLE_ENTER_CLASS, BUBBLE_ENTER_SELF_CLASS, MessageBubble } from '../MessageBubble';
import { NewChannelDialog } from '../NewChannelDialog';
import { NewPollDialog, pollValidationError } from '../NewPollDialog';
import { PendingMessageBubble } from '../PendingMessageBubble';
import { RoomSidePanel } from '../RoomSidePanel';
import { buildExternalPicker } from '../state/externalPicker';
import { chatNav } from '../state/chatNav';
import { clearMessageLive, liveIdsKey, markMessageLive, useLiveMessageIds } from '../state/liveMessages';
import { handOffPendingEnter } from '../state/pendingEnter';
import { useChatQueryClient } from '../../../api/queries/chatKeys';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import type { ChatMessage } from '../mentionBuzzTypes';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const MAYA_ID = usersFixture[2].id;
const SAM_ID = '0193b2c4-0000-7000-8000-00000000e001';

const MEMBERS: Member[] = [
  { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: MAYA_ID, displayName: 'Maya Patel', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 2 },
  { userId: SAM_ID, displayName: 'Sam Rivera', isGuest: false, isExternal: true, isActive: true, lastReadSeq: 1 },
];

function makeProfile(id: string, name: string, orgRole: UserProfile['orgRole'] = 'member'): UserProfile {
  return {
    id,
    name,
    initials: name.slice(0, 2).toUpperCase(),
    role: 'Member',
    departmentId: 'd1',
    departmentName: 'Product',
    email: `${name.toLowerCase().replace(/\s+/g, '.')}@rantai.test`,
    orgRole,
    workingHours: '09:00 - 18:00',
    timezone: 'UTC',
    status: 'available',
    avatarColor: '#3A5A8C',
  };
}

const USERS_BY_ID = new Map<string, UserProfile>([
  [ALEX_ID, makeProfile(ALEX_ID, 'Alex Morgan')],
  [JORDAN_ID, makeProfile(JORDAN_ID, 'Jordan Lee')],
  [MAYA_ID, makeProfile(MAYA_ID, 'Maya Patel')],
]);

function makeConv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-04T09:00:00.000Z';
  return {
    id: 'c-1',
    kind: 'channel',
    name: 'Product Team',
    description: 'Team chat',
    peer: null,
    hasExternalGuests: false,
    memberCount: 4,
    lastSeq: 5,
    lastReadSeq: 5,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
    isExternal: false,
    createdBy: ALEX_ID,
    ...over,
  };
}

function makeMsg(seq: number, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: 'c-1',
    seq,
    senderId: JORDAN_ID,
    body: `Message ${seq}`,
    attachments: [],
    createdAt: `2026-12-04T09:${String(seq).padStart(2, '0')}:00.000Z`,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    rev: 0,
    kind: 'text',
    mentionUserIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    card: null,
    system: null,
    ...over,
  } as ChatMessage;
}

function makeRuntime(handler?: (req: { method: string; path: string; headers?: Record<string, string>; body?: unknown }) => unknown): RuntimeHandle {
  const transport = {
    async request<T>(req: { method: string; path: string }): Promise<T> {
      if (handler) return handler(req) as T;
      return { data: [], nextCursor: null } as T;
    },
  };
  return {
    router: {
      auth: transport as never,
      forFeature: () => transport as never,
      external: () => async () => new Response(null, { status: 200 }),
    },
    setActingUser() {},
    resetDemo() {},
  } as RuntimeHandle;
}

function wrap(ui: React.ReactElement, handler?: (req: { method: string; path: string; headers?: Record<string, string>; body?: unknown }) => unknown, sharedQc?: QueryClient) {
  const qc = sharedQc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime(handler)}>
          <AccessProvider
            config={{ mode: 'api', hybrid: false }}
            capabilities={['chat', 'contacts']}
            migrated={['chat', 'contacts']}
          >
            {ui}
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function wrapWithAchilles(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime()}>
          <AccessProvider
            config={{ mode: 'api', hybrid: false }}
            capabilities={['chat', 'contacts']}
            migrated={['chat', 'contacts']}
          >
            <AchillesProvider dataSource={seedWorkspaceDataSource}>{ui}</AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('CardMessage renderer', () => {
  it('disables buttons not allowed for the viewer, marks the selected choice, and styles danger', () => {
    const card = {
      cardType: 'chat.poll',
      title: 'Lunch?',
      text: null,
      status: 'Open',
      fields: [{ label: 'Pizza', value: '2' }],
      actions: [
        { id: 'vote', label: 'Pizza', style: 'primary' as const, value: { optionId: 'o0' }, isDisabled: false, allowedUserIds: null, selectedUserIds: [JORDAN_ID] },
        { id: 'vote', label: 'Sushi', style: 'default' as const, value: { optionId: 'o1' }, isDisabled: true, allowedUserIds: null, selectedUserIds: [] },
        { id: 'close', label: 'Close poll', style: 'danger' as const, value: null, isDisabled: false, allowedUserIds: [ALEX_ID], selectedUserIds: [] },
      ],
    };
    wrap(<CardMessage card={card} selfUserId={JORDAN_ID} />);
    const actions = screen.getByTestId('card-actions');
    const buttons = within(actions).getAllByRole('button');
    expect(buttons).toHaveLength(3);
    // Sushi is disabled via isDisabled.
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    // Close is disabled for Jordan (only Alex allowed) and styled danger.
    expect((buttons[2] as HTMLButtonElement).disabled).toBe(true);
    expect(buttons[2].className).toMatch(/rose/);
    // Pizza is selected for Jordan.
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[0].getAttribute('data-selected')).toBe('true');
  });

  it('names each poll option with its vote count and the own vote', () => {
    const vote = (label: string, optionId: string, selectedUserIds: string[]) => ({
      id: 'vote', label, style: 'default' as const, value: { optionId }, isDisabled: false, allowedUserIds: null, selectedUserIds,
    });
    const card = {
      cardType: 'chat.poll',
      title: 'Lunch?',
      text: null,
      status: 'Open',
      fields: [{ label: 'Pizza', value: '2' }, { label: 'Sushi', value: '1' }, { label: 'Tacos', value: '0' }],
      actions: [vote('Pizza', 'o0', [JORDAN_ID]), vote('Sushi', 'o1', []), vote('Tacos', 'o2', [])],
    };
    wrap(<CardMessage card={card} selfUserId={JORDAN_ID} />);
    const names = within(screen.getByTestId('card-actions')).getAllByRole('button').map((b) => b.getAttribute('aria-label'));
    expect(names).toEqual(['Pizza, 2 votes, your vote', 'Sushi, 1 vote', 'Tacos, 0 votes']);
  });

  it('calls cardAction with the action value on click', async () => {
    const user = userEvent.setup();
    const calls: Array<{ messageId: string; actionId: string; value: unknown }> = [];
    const card = {
      cardType: 'chat.poll',
      title: 'Lunch?',
      text: null,
      status: null,
      fields: [],
      actions: [
        { id: 'vote', label: 'Pizza', style: 'primary' as const, value: { optionId: 'o0' }, isDisabled: false, allowedUserIds: null, selectedUserIds: [] },
      ],
    };
    const msg = makeMsg(1, { kind: 'card', body: 'Lunch?', card } as Partial<ChatMessage>);
    wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={msg}
        isSelf={false}
        position="single"
        members={MEMBERS}
        timeZone="UTC"
        selfUserId={JORDAN_ID}
        onCardAction={(messageId, _index, actionId, value) => calls.push({ messageId, actionId, value })}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Pizza' }));
    expect(calls).toEqual([{ messageId: msg.id, actionId: 'vote', value: { optionId: 'o0' } }]);
  });

  it('renders system messages through SystemMessageRow', () => {
    const msg = makeMsg(2, {
      kind: 'system',
      body: 'Alex Morgan added Sam Rivera.',
      system: { type: 'members_added', actorId: ALEX_ID, userIds: [SAM_ID] },
    } as Partial<ChatMessage>);
    wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={msg}
        isSelf={false}
        position="single"
        members={MEMBERS}
        timeZone="UTC"
      />
    );
    expect(screen.getByTestId('system-message-row').textContent).toMatch(/added Sam Rivera/);
  });
});

describe('NewPollDialog', () => {
  it('validates question and 2 to 10 unique options', () => {
    expect(pollValidationError('', ['', ''])).toMatch(/Question/);
    expect(pollValidationError('Q', ['Only one'])).toMatch(/2 to 10/);
    expect(pollValidationError('Q', ['A', 'A'])).toMatch(/repeat/);
    expect(pollValidationError('Q', ['A', 'B'])).toBeNull();
  });

  it('renders nothing for guests', () => {
    wrap(<NewPollDialog open conversationId="c-1" isGuest onOpenChange={() => {}} />);
    expectAbsent(screen.queryByText('Create poll'));
  });

  it('keeps Create disabled until the poll is valid', async () => {
    const user = userEvent.setup();
    wrap(<NewPollDialog open conversationId="c-1" isGuest={false} onOpenChange={() => {}} />);
    const submit = (await screen.findByRole('button', { name: 'Create poll' })) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(screen.getByLabelText('Question'), 'Lunch?');
    await user.type(screen.getByLabelText('Option 1'), 'Pizza');
    await user.type(screen.getByLabelText('Option 2'), 'Sushi');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Create poll' }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('Composer poll entry', () => {
  it('shows the poll entry for members and hides it for guests', () => {
    const { rerender } = wrap(
      <Composer conversation={makeConv()} isGuest={false} onSend={() => Promise.resolve(null)} />
    );
    expect(screen.getByLabelText('Add to message')).toBeTruthy();
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <Composer conversation={makeConv()} isGuest onSend={() => Promise.resolve(null)} />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    expectAbsent(screen.queryByLabelText('Add to message'));
  });
});

describe('External picker source', () => {
  it('lists own-org non-guests plus accepted contacts and skips guests and self', () => {
    const orgMembers = [
      { id: ALEX_ID, name: 'Alex Morgan', role: 'Owner', email: 'alex@rantai.test', orgRole: 'owner' },
      { id: JORDAN_ID, name: 'Jordan Lee', role: 'Member', email: 'jordan@rantai.test', orgRole: 'member' },
      { id: 'guest-id', name: 'Guest One', role: 'Guest', email: 'g@x.test', orgRole: 'guest' },
    ];
    const externals = [
      {
        id: 'ec-1',
        email: 'sam@brightline.test',
        status: 'accepted' as const,
        direction: 'incoming' as const,
        createdAt: '',
        updatedAt: '',
        contact: { userId: SAM_ID, displayName: 'Sam Rivera', email: 'sam@brightline.test', organizationName: 'Brightline' },
      },
      {
        id: 'ec-2',
        email: 'pending@x.test',
        status: 'pending' as const,
        direction: 'outgoing' as const,
        createdAt: '',
        updatedAt: '',
        contact: { userId: 'pending-id', displayName: 'Pending One', email: 'pending@x.test', organizationName: 'Other' },
      },
    ];
    const items = buildExternalPicker(orgMembers, externals as never, ALEX_ID);
    expect(items.map((i) => i.userId)).toEqual([JORDAN_ID, SAM_ID]);
    expect(items.find((i) => i.userId === SAM_ID)?.isExternal).toBe(true);
    expect(items.find((i) => i.userId === JORDAN_ID)?.isExternal).toBe(false);
  });
});

describe('NewChannelDialog external switch', () => {
  it('shows an External group switch and sends isExternal', async () => {
    const user = userEvent.setup();
    const seen: unknown[] = [];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider
            runtime={makeRuntime((req) => {
              if (req.method === 'POST' && req.path === '/v1/conversations') {
                seen.push(req.body);
                return makeConv({ id: 'new-1', name: 'Ext', isExternal: true });
              }
              return { data: [], nextCursor: null };
            })}
          >
            <AccessProvider
              config={{ mode: 'api', hybrid: false }}
              capabilities={['chat', 'contacts']}
              migrated={['chat', 'contacts']}
            >
              <AchillesProvider dataSource={seedWorkspaceDataSource}>
                <NewChannelDialog open preselectedUserIds={[]} isGuest={false} onOpenChange={() => {}} />
              </AchillesProvider>
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    const toggle = (await screen.findByLabelText(/External group/i)) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await user.click(toggle);
    expect(toggle.checked).toBe(true);
    await user.type(screen.getByLabelText('Group Name'), 'Ext');
    await user.click(screen.getByRole('button', { name: 'Create Group' }));
    await waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]).toEqual(expect.objectContaining({ kind: 'channel', isExternal: true }));
  });
});

describe('Group info remove actions in an external group', () => {
  function renderPanel(currentUser: UserProfile, members: Member[]) {
    return wrap(
      <RoomSidePanel
        conversation={makeConv({ isExternal: true, createdBy: ALEX_ID })}
        openThreadRootId={null}
        pinsOpen={false}
        groupInfoOpen
        onAddMembers={() => {}}
        members={members}
        usersById={USERS_BY_ID}
        currentUser={currentUser}
        isGuest={false}
        timeZone="UTC"
        onJump={() => {}}
        onToggleReaction={() => {}}
        onTogglePin={() => {}}
      />
    );
  }

  async function menuItemsFor(user: ReturnType<typeof userEvent.setup>, name: string): Promise<string[] | null> {
    const trigger = screen.queryByRole('button', { name: `Options for ${name}` });
    if (!trigger) return null;
    await user.click(trigger);
    const labels = (await screen.findAllByRole('menuitem')).map((item) => item.textContent ?? '');
    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(screen.queryByRole('menu')));
    return labels;
  }

  // Seen from the host org: Alex created the group and owns it, Sam joined from a contact's org.
  const HOST_VIEW: Member[] = [
    { ...MEMBERS[0], role: 'owner' },
    { ...MEMBERS[1], role: 'member' },
    { ...MEMBERS[2], role: 'member' },
    { ...MEMBERS[3], role: 'member' },
  ];

  it('lets the group owner remove anyone, external members included', async () => {
    const user = userEvent.setup();
    renderPanel(makeProfile(ALEX_ID, 'Alex Morgan', 'member'), HOST_VIEW);
    expect(screen.getByText('External')).toBeTruthy();
    expect(await menuItemsFor(user, 'Sam Rivera')).toContain('Remove from group');
    expect(await menuItemsFor(user, 'Jordan Lee')).toContain('Remove from group');
  });

  it('gives a host org admin without a group role no remove action', () => {
    renderPanel(makeProfile(MAYA_ID, 'Maya Patel', 'admin'), HOST_VIEW);
    expectAbsent(screen.queryByRole('button', { name: /^Options for / }));
  });

  it('lets a guest org admin remove only the members of their own org', async () => {
    const user = userEvent.setup();
    // Seen from Maya's guest org: the host owner is external, Jordan is Maya's colleague.
    const guestView: Member[] = [
      { ...MEMBERS[0], role: 'owner', isExternal: true },
      { ...MEMBERS[1], role: 'member' },
      { ...MEMBERS[2], role: 'member' },
    ];
    renderPanel(makeProfile(MAYA_ID, 'Maya Patel', 'admin'), guestView);
    expect(await menuItemsFor(user, 'Jordan Lee')).toEqual(['Remove from group']);
    expect(await menuItemsFor(user, 'Alex Morgan')).toBeNull();
  });
});

describe('ConversationHeader labels', () => {
  function renderHeader(conv: Conversation) {
    return wrap(
      <ConversationHeader
        conversation={conv}
        isGuest={false}
        usersById={USERS_BY_ID}
        onBack={() => {}}
        onOpenAddMembers={() => {}}
      />
    );
  }

  it('shows External Contact for ext_dm, External for an external group, External Guest otherwise', () => {
    const { unmount } = renderHeader(makeConv({ kind: 'ext_dm', isExternal: true }));
    expect(screen.getByText('External Contact')).toBeTruthy();
    unmount();
    const second = renderHeader(makeConv({ kind: 'channel', isExternal: true, hasExternalGuests: false }));
    expect(screen.getByText('External')).toBeTruthy();
    second.unmount();
    renderHeader(makeConv({ kind: 'channel', isExternal: false, hasExternalGuests: true }));
    expect(screen.getByText('External Guest')).toBeTruthy();
  });
});

describe('Bubble enter animation', () => {
  it('animates a live-appended message but not history', () => {
    const live = makeMsg(6, { senderId: JORDAN_ID });
    const history = makeMsg(3, { senderId: JORDAN_ID });
    const { unmount } = wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={live}
        isSelf={false}
        position="single"
        members={MEMBERS}
        timeZone="UTC"
        selfUserId={ALEX_ID}
        animateEnter
      />
    );
    const liveBubble = screen.getByTestId('message-bubble');
    expect(liveBubble.getAttribute('data-enter-animation')).toBe('true');
    expect(liveBubble.className).toMatch(/animate-in/);
    unmount();
    wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={history}
        isSelf={false}
        position="single"
        members={MEMBERS}
        timeZone="UTC"
        selfUserId={ALEX_ID}
      />
    );
    const historyBubble = screen.getByTestId('message-bubble');
    expect(historyBubble.getAttribute('data-enter-animation')).toBe('false');
    expect(historyBubble.className).not.toMatch(/animate-in/);
  });

  it('animates the pending bubble and never replays it on the pending-to-sent switch', () => {
    wrap(<PendingMessageBubble conversationId="c-1" pending={{ key: 'k-1', body: 'Hi', attachmentIds: [], status: 'sending', retryable: true }} onRetry={() => {}} />);
    const pending = screen.getByTestId('pending-message-bubble');
    expect(pending.getAttribute('data-enter-animation')).toBe('true');
    expect(pending.className).toMatch(/animate-in/);
    cleanup();
    const sent = makeMsg(7, { senderId: ALEX_ID, body: 'Hi' });
    wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={sent}
        isSelf
        position="single"
        members={MEMBERS}
        timeZone="UTC"
        selfUserId={ALEX_ID}
      />
    );
    expect(screen.getByTestId('message-bubble').getAttribute('data-enter-animation')).toBe('false');
  });

  it('lets the sent bubble carry on the enter animation its pending bubble started', () => {
    handOffPendingEnter('c-1', 'k-hand', 'msg-hand');
    const sent = makeMsg(8, { id: 'msg-hand', senderId: ALEX_ID, body: 'Hi' });
    wrap(<MessageBubble conversationId="c-1" conversationKind="channel" message={sent} isSelf position="single" members={MEMBERS} timeZone="UTC" selfUserId={ALEX_ID} />);
    const bubble = screen.getByTestId('message-bubble');
    expect(bubble.getAttribute('data-enter-animation')).toBe('true');
    expect(bubble.style.animationDelay).toMatch(/^-\d+ms$|^$/);
  });

  it('gives own bubbles the scale-0.98 rise on top of the shared enter class', () => {
    expect(BUBBLE_ENTER_SELF_CLASS).toContain('zoom-in-[0.98]');
    expect(BUBBLE_ENTER_SELF_CLASS).toContain('animate-in');
    expect(BUBBLE_ENTER_CLASS).not.toContain('zoom-in');
    expect(BUBBLE_ENTER_CLASS).toMatch(/motion-reduce:animate-none/);
  });
});

describe('live message markers', () => {
  function LiveProbe({ conversationId }: { conversationId: string }) {
    const liveIds = useLiveMessageIds(conversationId);
    return <div data-testid="live-probe" data-live={[...liveIds].sort().join(',')} />;
  }

  function EpochProbe() {
    const epoch = useSessionEpoch();
    const queryClient = useChatQueryClient();
    return (
      <div
        data-testid="epoch-probe"
        onClick={() => markMessageLive(queryClient, epoch, 'c-1', 'msg-live-1')}
      />
    );
  }

  it('marks a live id once, dedupes, and clears for a fresh load', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const epoch = 1;
    markMessageLive(qc, epoch, 'c-1', 'm-9');
    markMessageLive(qc, epoch, 'c-1', 'm-9');
    expect(qc.getQueryData<string[]>(liveIdsKey(epoch, 'c-1'))).toEqual(['m-9']);
    clearMessageLive(qc, epoch, 'c-1');
    expect(qc.getQueryData<string[]>(liveIdsKey(epoch, 'c-1'))).toEqual([]);
  });

  it('drops the live set when the conversation is reopened, so a switch never replays', async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = wrap(
      <>
        <EpochProbe />
        <LiveProbe conversationId="c-1" />
      </>,
      undefined,
      qc
    );
    // A socket arrival marks the id live while the room is open.
    await user.click(screen.getByTestId('epoch-probe'));
    await waitFor(() =>
      expect(first.getByTestId('live-probe').getAttribute('data-live')).toBe('msg-live-1')
    );
    first.unmount();
    // Reopening the room is a conversation switch: the set must be empty before the first paint.
    wrap(<LiveProbe conversationId="c-1" />, undefined, qc);
    expect(screen.getByTestId('live-probe').getAttribute('data-live')).toBe('');
  });

  it('reports no live id on the first render of a remount without a room switch', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Seed the old key under every epoch the test runtime may use.
    for (const epoch of [0, 1, 2]) markMessageLive(qc, epoch, 'c-1', 'msg-old');
    const seen: number[] = [];
    function RenderLog() {
      seen.push(useLiveMessageIds('c-1').size);
      return null;
    }
    wrap(<RenderLog />, undefined, qc);
    expect(seen[0]).toBe(0);
    expect(seen.every((size) => size === 0)).toBe(true);
  });
});
