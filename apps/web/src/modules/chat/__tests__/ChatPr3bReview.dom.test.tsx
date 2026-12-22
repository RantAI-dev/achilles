import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { useChatQueryClient } from '../../../api/queries/chatKeys';
import { RuntimeProvider, type RuntimeHandle, useSessionEpoch } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { AddMembersDialog } from '../AddMembersDialog';
import { CardMessage } from '../CardMessage';
import { ConversationHeader } from '../ConversationHeader';
import { BUBBLE_ENTER_CLASS } from '../MessageBubble';
import { MessageList } from '../MessageList';
import { NewChannelDialog } from '../NewChannelDialog';
import { NewPollDialog } from '../NewPollDialog';
import { PendingMessageBubble } from '../PendingMessageBubble';
import { RoomSidePanel } from '../RoomSidePanel';
import type { ChatMessage } from '../mentionBuzzTypes';
import { chatNav, useChatNav } from '../state/chatNav';
import type { MessageLog } from '../state/messageLog';
import { liveIdsKey, markMessageLive, useLiveMessageIds } from '../state/liveMessages';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const SAM_ID = '0193b2c4-0000-7000-8000-00000000e001';

const MEMBERS: Member[] = [
  { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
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

const ALEX = makeProfile(ALEX_ID, 'Alex Morgan', 'owner');
const USERS_BY_ID = new Map<string, UserProfile>([
  [ALEX_ID, ALEX],
  [JORDAN_ID, makeProfile(JORDAN_ID, 'Jordan Lee')],
]);

function makeConv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-04T09:00:00.000Z';
  return {
    id: 'c-1',
    kind: 'channel',
    name: 'Product Team',
    description: null,
    peer: null,
    hasExternalGuests: false,
    memberCount: 3,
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

type Req = { method: string; path: string; headers?: Record<string, string>; body?: unknown };

function makeRuntime(handler?: (req: Req) => unknown): RuntimeHandle {
  const transport = {
    async request<T>(req: Req): Promise<T> {
      if (handler) return (await handler(req)) as T;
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

function providers(ui: React.ReactElement, handler: ((req: Req) => unknown) | undefined, qc: QueryClient) {
  return (
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime(handler)}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat', 'contacts']} migrated={['chat', 'contacts']}>
            {ui}
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function wrap(ui: React.ReactElement, handler?: (req: Req) => unknown, qc?: QueryClient) {
  return render(providers(ui, handler, qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })));
}

function wrapWithAchilles(ui: React.ReactElement, handler?: (req: Req) => unknown) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime(handler)}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat', 'contacts']} migrated={['chat', 'contacts']}>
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

function cardMessage(seq: number, actions: Array<{ id: string; label: string; selectedUserIds?: string[] }>): ChatMessage {
  return makeMsg(seq, {
    kind: 'card',
    body: 'Lunch?',
    card: {
      cardType: 'chat.poll',
      title: 'Lunch?',
      text: null,
      status: null,
      fields: [],
      actions: actions.map((a) => ({
        id: a.id,
        label: a.label,
        style: 'default' as const,
        value: { optionId: a.label },
        isDisabled: false,
        allowedUserIds: null,
        selectedUserIds: a.selectedUserIds ?? [],
      })),
    },
  } as Partial<ChatMessage>) as ChatMessage;
}

function logWith(messages: Message[]): MessageLog {
  return { messages, loadedSeq: 5, olderCursor: null, hasOlder: false, pending: [], loaded: true };
}

function listProps(log: MessageLog) {
  return {
    conversationId: 'c-1',
    conversationKind: 'channel' as const,
    log,
    isLoading: false,
    isError: false,
    members: MEMBERS,
    usersById: USERS_BY_ID,
    currentUser: ALEX,
    loadingOlder: false,
    onLoadOlder: () => {},
    onRetry: () => {},
  };
}

describe('card busy state (review findings 1, 2)', () => {
  it('marks only the clicked option busy when two actions share one id', async () => {
    const user = userEvent.setup();
    const msg = cardMessage(1, [
      { id: 'vote', label: 'Pizza' },
      { id: 'vote', label: 'Sushi' },
    ]);
    wrap(<MessageList {...listProps(logWith([msg]))} />, () => new Promise(() => {}));
    await user.click(screen.getByRole('button', { name: 'Pizza' }));
    expect(screen.getByRole('button', { name: 'Working…' })).toBeTruthy();
    const sushi = screen.getByRole('button', { name: 'Sushi' }) as HTMLButtonElement;
    expect(sushi.disabled).toBe(false);
  });

  it('keeps a second card busy when the first request settles', async () => {
    const user = userEvent.setup();
    const resolvers: Array<() => void> = [];
    const first = cardMessage(1, [{ id: 'vote', label: 'Pizza' }]);
    const second = cardMessage(2, [{ id: 'vote', label: 'Tacos' }]);
    wrap(
      <MessageList {...listProps(logWith([first, second]))} />,
      () => new Promise((resolve) => resolvers.push(() => resolve({ data: [], nextCursor: null })))
    );
    await user.click(screen.getByRole('button', { name: 'Pizza' }));
    await user.click(screen.getByRole('button', { name: 'Tacos' }));
    expect(screen.getAllByRole('button', { name: 'Working…' })).toHaveLength(2);
    resolvers[0]();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Working…' })).toHaveLength(1));
    // Only the second request is still in flight.
    expect(screen.getByRole('button', { name: 'Working…' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pizza' })).toBeTruthy();
  });
});

describe('poll idempotency keys (review finding 3)', () => {
  it('reuses the key for a retry of the same content and mints a new one when the content changes', async () => {
    const user = userEvent.setup();
    const keys: string[] = [];
    let calls = 0;
    const handler = (req: Req) => {
      if (!req.path.includes('/cards')) return { data: [], nextCursor: null };
      keys.push(req.headers?.['Idempotency-Key'] ?? '');
      calls += 1;
      if (calls === 1) throw new Error('network down');
      return makeMsg(9, { kind: 'card', card: null } as Partial<ChatMessage>);
    };
    wrap(<NewPollDialog open conversationId="c-1" isGuest={false} onOpenChange={() => {}} />, handler);
    await user.type(screen.getByLabelText('Question'), 'Lunch?');
    await user.type(screen.getByLabelText('Option 1'), 'Pizza');
    await user.type(screen.getByLabelText('Option 2'), 'Sushi');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[1]).toBe(keys[0]);

    await user.clear(screen.getByLabelText('Option 2'));
    await user.type(screen.getByLabelText('Option 2'), 'Tacos');
    await user.click(screen.getByRole('button', { name: 'Create poll' }));
    await waitFor(() => expect(keys).toHaveLength(3));
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe('live marker session (review finding 4)', () => {
  it('does not show the previous visit ids on the first render after switching back', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let epoch = 0;
    const seen: string[] = [];
    function Probe({ conversationId }: { conversationId: string }) {
      epoch = useSessionEpoch();
      const ids = useLiveMessageIds(conversationId);
      seen.push([...ids].join(','));
      return null;
    }
    chatNav.setActiveConversationId('c-1');
    wrap(<Probe conversationId="c-1" />, undefined, qc).unmount();
    markMessageLive(qc, epoch, 'c-1', 'm-9');
    chatNav.setActiveConversationId('c-2');
    chatNav.setActiveConversationId('c-1');
    seen.length = 0;
    wrap(<Probe conversationId="c-1" />, undefined, qc);
    expect(seen[0]).toBe('');
  });
});

describe('live marker cap (review finding 9)', () => {
  it('keeps only the last 200 live ids', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (let i = 0; i < 250; i += 1) markMessageLive(qc, 1, 'c-1', `m-${i}`);
    const ids = qc.getQueryData<string[]>(liveIdsKey(1, 'c-1')) ?? [];
    expect(ids).toHaveLength(200);
    expect(ids[0]).toBe('m-50');
    expect(ids[199]).toBe('m-249');
  });
});

describe('pending bubble enter animation (review finding 5)', () => {
  it('does not replay the enter animation when the same pending send remounts', () => {
    const pending = { key: 'k-remount', body: 'Hi', attachmentIds: [], status: 'sending' as const, retryable: true };
    const first = wrap(<PendingMessageBubble conversationId="c-1" pending={pending} onRetry={() => {}} />);
    expect(first.getByTestId('pending-message-bubble').className).toMatch(/animate-in/);
    first.unmount();
    wrap(<PendingMessageBubble conversationId="c-1" pending={pending} onRetry={() => {}} />);
    expect(screen.getByTestId('pending-message-bubble').className).not.toMatch(/animate-in/);
  });
});

describe('external toggle in new group dialog (review finding 6)', () => {
  it('drops an external contact selected in external mode when the group turns internal', async () => {
    const user = userEvent.setup();
    const acceptedSam = {
      id: 'ec-1',
      email: 'sam@brightline.test',
      status: 'accepted',
      direction: 'incoming',
      createdAt: '',
      updatedAt: '',
      contact: { userId: SAM_ID, displayName: 'Sam Rivera', email: 'sam@brightline.test', organizationName: 'Brightline' },
    };
    const handler = (req: Req) =>
      req.path.startsWith('/v1/contacts/external') ? { data: [acceptedSam], nextCursor: null } : { data: [], nextCursor: null };
    wrapWithAchilles(<NewChannelDialog open preselectedUserIds={[]} isGuest={false} onOpenChange={() => {}} />, handler);
    const toggle = document.getElementById('new-channel-external') as HTMLInputElement;
    await user.click(toggle);
    await user.click(await screen.findByRole('button', { name: /Sam Rivera/ }));
    expect(screen.getByText('Add Members (1 selected)')).toBeTruthy();
    await user.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(screen.getByText('Add Members (0 selected)')).toBeTruthy();
  });
});

describe('selection on picker buttons (review findings 7, 11)', () => {
  it('exposes the new group picker selection with aria-pressed', async () => {
    const user = userEvent.setup();
    wrapWithAchilles(<NewChannelDialog open preselectedUserIds={[]} isGuest={false} onOpenChange={() => {}} />);
    const candidate = screen.getByRole('button', { name: /Jordan Lee/ });
    expect(candidate.getAttribute('aria-pressed')).toBe('false');
    await user.click(candidate);
    expect(candidate.getAttribute('aria-pressed')).toBe('true');
  });

  it('exposes the add members picker selection with aria-pressed', async () => {
    const user = userEvent.setup();
    wrapWithAchilles(
      <AddMembersDialog open conversation={makeConv()} members={[MEMBERS[0]]} isGuest={false} onOpenChange={() => {}} />
    );
    const candidate = screen.getByRole('button', { name: /Jordan Lee/ });
    expect(candidate.getAttribute('aria-pressed')).toBe('false');
    await user.click(candidate);
    expect(candidate.getAttribute('aria-pressed')).toBe('true');
  });

  it('gives aria-pressed only to actions that carry a selection', () => {
    const card = {
      cardType: 'chat.poll',
      title: 'Lunch?',
      text: null,
      status: null,
      fields: [],
      actions: [
        { id: 'vote', label: 'Pizza', style: 'default' as const, value: null, isDisabled: false, allowedUserIds: null, selectedUserIds: [JORDAN_ID] },
        { id: 'close', label: 'Close poll', style: 'danger' as const, value: null, isDisabled: false, allowedUserIds: null, selectedUserIds: [] },
      ],
    };
    wrap(<CardMessage card={card} selfUserId={ALEX_ID} />);
    const actions = within(screen.getByTestId('card-actions'));
    expect(actions.getByRole('button', { name: 'Pizza' }).getAttribute('aria-pressed')).toBe('false');
    expect(actions.getByRole('button', { name: 'Close poll' }).hasAttribute('aria-pressed')).toBe(false);
  });

  it('keeps vote buttons as toggles on a poll nobody has voted on yet', () => {
    const vote = (label: string) => ({ id: 'vote', label, style: 'default' as const, value: null, isDisabled: false, allowedUserIds: null, selectedUserIds: [] });
    const card = { cardType: 'chat.poll', title: 'Lunch?', text: null, status: null, fields: [], actions: [vote('Pizza'), vote('Sushi')] };
    wrap(<CardMessage card={card} selfUserId={ALEX_ID} />);
    const actions = within(screen.getByTestId('card-actions'));
    expect(actions.getByRole('button', { name: 'Pizza' }).getAttribute('aria-pressed')).toBe('false');
    expect(actions.getByRole('button', { name: 'Sushi' }).getAttribute('aria-pressed')).toBe('false');
  });
});

describe('members reachable in an external group (review finding 8)', () => {
  it('opens group info from the header and offers the remove action', async () => {
    const user = userEvent.setup();
    const conv = makeConv({ isExternal: true, createdBy: ALEX_ID });
    const members = MEMBERS.map((m) => ({ ...m, role: m.userId === ALEX_ID ? ('owner' as const) : ('member' as const) }));
    function Room() {
      const { groupInfoOpen } = useChatNav();
      return (
        <>
          <ConversationHeader
            conversation={conv}
            isGuest={false}
            usersById={USERS_BY_ID}
            onBack={() => {}}
            onOpenAddMembers={() => {}}
            groupInfoOpen={groupInfoOpen}
            onOpenGroupInfo={() => chatNav.setGroupInfoOpen(!groupInfoOpen)}
          />
          <RoomSidePanel
            conversation={conv}
            openThreadRootId={null}
            pinsOpen={false}
            groupInfoOpen={groupInfoOpen}
            onAddMembers={() => {}}
            members={members}
            usersById={USERS_BY_ID}
            currentUser={ALEX}
            isGuest={false}
            timeZone="UTC"
            onJump={() => {}}
            onToggleReaction={() => {}}
            onTogglePin={() => {}}
          />
        </>
      );
    }
    wrap(<Room />);
    expectAbsent(screen.queryByRole('button', { name: 'Options for Sam Rivera' }));
    await user.click(screen.getByRole('button', { name: 'Details' }));
    await user.click(screen.getByRole('button', { name: 'Options for Sam Rivera' }));
    expect(await screen.findByRole('menuitem', { name: 'Remove from group' })).toBeTruthy();
  });
});

describe('bubble enter duration (review finding 10)', () => {
  it('sets the 180 ms enter through the animation duration, not the transition duration', () => {
    expect(BUBBLE_ENTER_CLASS).toContain('animation-duration-[180ms]');
    expect(BUBBLE_ENTER_CLASS).not.toMatch(/(^|\s)duration-\[/);
  });
});
