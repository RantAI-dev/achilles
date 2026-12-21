import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Member } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { BuzzBanner } from '../BuzzBanner';
import { BuzzDialog } from '../BuzzDialog';
import { BuzzReceipts } from '../BuzzReceipts';
import { Composer } from '../Composer';
import { MessageBubble } from '../MessageBubble';
import { MessageList } from '../MessageList';
import { MessageText } from '../MessageText';
import type { Buzz, ChatMessage, ComposerMentions, MentionCandidate, PendingBuzz } from '../mentionBuzzTypes';
import { SystemMessageRow } from '../SystemMessageRow';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const MAYA_ID = usersFixture[2].id;
const SAM_ID = '0193b2c4-0000-7000-8000-00000000e001';

const CANDIDATES: MentionCandidate[] = [
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isExternal: false },
  { userId: MAYA_ID, displayName: 'Maya Patel', isExternal: false },
  { userId: SAM_ID, displayName: 'Sam Rivera', isExternal: true },
];

const MEMBERS: Member[] = [
  { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: MAYA_ID, displayName: 'Maya Patel', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 2 },
  { userId: SAM_ID, displayName: 'Sam Rivera', isGuest: false, isExternal: true, isActive: true, lastReadSeq: 1 },
];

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

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime()}>
          <AccessProvider
            config={{ mode: 'api', hybrid: false }}
            capabilities={['chat']}
            migrated={['chat']}
          >
            {ui}
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function withMobileMedia(matches: boolean, fn: () => void | Promise<void>) {
  const orig = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes('max-width: 767px') ? matches : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
  return Promise.resolve(fn()).finally(() => {
    window.matchMedia = orig;
  });
}

afterEach(() => {
  cleanup();
  resetAllStores();
});

describe('MentionPicker & Composer mentions', () => {
  it('opens on @, filters candidates, navigates with arrows/Enter, closes on Esc, and hides @all when disallowed', async () => {
    const user = userEvent.setup();
    const sent: Array<{ body: string; mentions?: ComposerMentions }> = [];

    const { rerender } = wrap(
      <Composer
        conversation={makeConv()}
        mentionCandidates={CANDIDATES}
        canMentionAll
        onSend={async (body, _ids, mentions) => {
          sent.push({ body, mentions });
        }}
      />
    );

    const input = screen.getByLabelText('Message input') as HTMLInputElement;
    await user.type(input, 'Hey @');

    const listbox = await screen.findByRole('listbox', { name: 'Mention suggestions' });
    const options = within(listbox).getAllByRole('option');
    expect(options.length).toBe(4);
    expect(within(listbox).getByText('@all')).toBeTruthy();
    expect(within(listbox).getByText('External')).toBeTruthy();
    expect(options[0].getAttribute('aria-selected')).toBe('true');

    // Keyboard down moves selection to Jordan Lee, Enter inserts `@Jordan Lee `.
    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(input.value).toBe('Hey @Jordan Lee ');
    expect(sent).toEqual([]);

    // Esc closes the picker without submitting or modifying the typed `@ma`.
    await user.type(input, 'and @ma');
    const filteredBox = await screen.findByRole('listbox', { name: 'Mention suggestions' });
    expect(within(filteredBox).getAllByRole('option')).toHaveLength(1);
    expect(within(filteredBox).getByText('Maya Patel')).toBeTruthy();

    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    expect(input.value).toBe('Hey @Jordan Lee and @ma');

    // Guest (`canMentionAll=false`) never sees `@all`.
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <Composer
                conversation={makeConv()}
                mentionCandidates={CANDIDATES}
                canMentionAll={false}
                onSend={async (body, _ids, mentions) => {
                  sent.push({ body, mentions });
                }}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    await user.clear(input);
    await user.type(input, '@');
    const guestBox = await screen.findByRole('listbox', { name: 'Mention suggestions' });
    expectAbsent(within(guestBox).queryByText('@all'));
    expect(within(guestBox).getAllByRole('option')).toHaveLength(3);
  });

  it('prunes deleted mentions on send and omits mentions when none remain', async () => {
    const user = userEvent.setup();
    const sent: Array<{ body: string; argsLength: number; mentions?: ComposerMentions }> = [];

    wrap(
      <Composer
        conversation={makeConv()}
        mentionCandidates={CANDIDATES}
        canMentionAll
        onSend={async (...args) => {
          sent.push({ body: args[0], argsLength: args.length, mentions: args[2] });
        }}
      />
    );

    const input = screen.getByLabelText('Message input') as HTMLInputElement;

    // Pick Jordan and Maya, then delete `@Maya Patel` before sending.
    await user.type(input, '@Jor');
    await screen.findByRole('listbox');
    await user.keyboard('{Enter}');
    await user.type(input, '@May');
    await screen.findByRole('listbox');
    await user.keyboard('{Enter}');

    expect(input.value).toBe('@Jordan Lee @Maya Patel ');
    await user.clear(input);
    await user.type(input, '@Jordan Lee only');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(sent).toEqual([
      {
        body: '@Jordan Lee only',
        argsLength: 3,
        mentions: { mentionUserIds: [JORDAN_ID], hasMentionAll: false },
      },
    ]);

    // Pick `@all`, then remove it before sending -> omits the 3rd `mentions` arg.
    await user.type(input, '@');
    await screen.findByRole('listbox');
    await user.keyboard('{Enter}');
    expect(input.value).toBe('@all ');
    await user.clear(input);
    await user.type(input, 'Plain message');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(sent[1]).toEqual({
      body: 'Plain message',
      argsLength: 2,
      mentions: undefined,
    });
  });
});

describe('Composer mention formatting', () => {
  it('draws picked mentions in their message colours while typing, and drops one that is edited away', async () => {
    const user = userEvent.setup();
    const { container } = wrap(
      <Composer conversation={makeConv()} mentionCandidates={CANDIDATES} canMentionAll onSend={async () => {}} />
    );
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    const marks = () =>
      Array.from(container.querySelectorAll('[data-composer-mention]')).map((el) => [
        el.textContent,
        el.className.includes('text-mention-self-text') ? 'self' : 'link',
      ]);

    expect(marks()).toEqual([]);
    expect(input.className).toContain('text-foreground');

    await user.type(input, '@');
    await screen.findByRole('listbox');
    await user.keyboard('{Enter}');
    await user.type(input, '@Jor');
    await screen.findByRole('listbox');
    await user.keyboard('{Enter}');
    await user.type(input, 'nice work');

    expect(marks()).toEqual([
      ['@all', 'self'],
      ['@Jordan Lee', 'link'],
    ]);
    // The mirror draws the letters; the textarea keeps only the caret.
    expect(input.className).toContain('text-transparent');

    await user.clear(input);
    await user.type(input, '@Jordan nice work');
    expect(marks()).toEqual([]);
    expect(input.className).toContain('text-foreground');
  });
  it('lines the mirror up with a field that was already scrolled when the first mention lands', async () => {
    const user = userEvent.setup();
    const { container } = wrap(
      <Composer conversation={makeConv()} mentionCandidates={CANDIDATES} canMentionAll onSend={async () => {}} />
    );
    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    await user.type(input, 'line one{Shift>}{Enter}{/Shift}line two{Shift>}{Enter}{/Shift}');
    input.scrollTop = 40;
    await user.type(input, '@Jor');
    await screen.findByRole('listbox');
    await user.keyboard('{Enter}');
    const mirror = container.querySelector('[data-composer-mention]')?.parentElement as HTMLElement;
    expect(mirror.scrollTop).toBe(40);
  });
});

describe('MessageText mention highlights', () => {
  it('highlights listed mentions with a stronger style for the viewer and @all, ignoring unlisted @names', () => {
    const nameOf = (id: string) =>
      id === ALEX_ID ? 'Alex Morgan' : id === JORDAN_ID ? 'Jordan Lee' : null;

    const { container } = render(
      <MessageText
        body="Hi @Alex Morgan, @Jordan Lee, @Maya Patel and @all"
        mentionUserIds={[ALEX_ID, JORDAN_ID]}
        hasMentionAll
        selfUserId={ALEX_ID}
        nameOf={nameOf}
      />
    );

    const chips = Array.from(container.querySelectorAll('[data-mention]'));
    expect(chips.map((el) => [el.textContent, el.getAttribute('data-mention-self')])).toEqual([
      ['@Alex Morgan', 'true'],
      ['@Jordan Lee', 'false'],
      ['@all', 'true'],
    ]);
    // A mention of you stands out by colour, as bold text with no background.
    expect(chips[0].className).toContain('text-mention-self-text');
    expect(chips[1].className).toContain('text-link');
    for (const chip of chips) expect(chip.className).not.toMatch(/\bbg-/);
  });
});

describe('Buzz toolbar action, BuzzDialog, Urgent marker & BuzzReceipts', () => {
  it('shows Buzz only on own non-system messages when canBuzz is true, hiding on others, system, and guests', async () => {
    const user = userEvent.setup();
    const buzzedIds: string[] = [];
    const ownMsg = makeMsg(1, { senderId: ALEX_ID, body: 'Own text' });
    const otherMsg = makeMsg(2, { senderId: JORDAN_ID, body: 'Other text' });
    const sysMsg = makeMsg(3, { senderId: ALEX_ID, kind: 'system', body: 'Alex added Sam' });

    const { rerender } = wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={ownMsg}
        isSelf
        position="single"
        members={MEMBERS}
        timeZone="UTC"
        selfUserId={ALEX_ID}
        canBuzz
        onBuzz={(id) => buzzedIds.push(id)}
      />
    );

    const buzzBtn = screen.getByRole('button', { name: 'Buzz' });
    await user.click(buzzBtn);
    expect(buzzedIds).toEqual([ownMsg.id]);

    // Guest (`canBuzz=false`) -> hidden.
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageBubble
                conversationId="c-1"
                conversationKind="channel"
                message={ownMsg}
                isSelf
                position="single"
                members={MEMBERS}
                timeZone="UTC"
                selfUserId={ALEX_ID}
                canBuzz={false}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    expectAbsent(screen.queryByRole('button', { name: 'Buzz' }));

    // Other user's message -> hidden even when `canBuzz=true`.
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageBubble
                conversationId="c-1"
                conversationKind="channel"
                message={otherMsg}
                isSelf={false}
                position="single"
                members={MEMBERS}
                timeZone="UTC"
                selfUserId={ALEX_ID}
                canBuzz
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    expectAbsent(screen.queryByRole('button', { name: 'Buzz' }));

    // System message -> hidden, renders SystemMessageRow with no hover toolbar.
    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageBubble
                conversationId="c-1"
                conversationKind="channel"
                message={sysMsg}
                isSelf
                position="single"
                members={MEMBERS}
                timeZone="UTC"
                selfUserId={ALEX_ID}
                canBuzz
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    expectAbsent(screen.queryByRole('button', { name: 'Buzz' }));
    expect(screen.getByTestId('system-message-row')).toBeTruthy();
  });

  it('BuzzDialog submits Everyone ({ isAll: true }) and Select members ({ recipientIds })', async () => {
    const user = userEvent.setup();
    const calls: Array<{ isAll?: boolean; recipientIds?: string[] }> = [];

    const { rerender } = render(
      <BuzzDialog
        open
        onOpenChange={() => {}}
        candidates={CANDIDATES}
        onBuzz={async (target) => {
          calls.push(target);
        }}
      />
    );

    // Mode 1: Everyone.
    await user.click(screen.getByRole('button', { name: 'Send Buzz' }));
    expect(calls[0]).toEqual({ isAll: true });

    // Reopen and test Mode 2: Select members checklist.
    rerender(
      <BuzzDialog
        open={false}
        onOpenChange={() => {}}
        candidates={CANDIDATES}
        onBuzz={async (target) => {
          calls.push(target);
        }}
      />
    );
    rerender(
      <BuzzDialog
        open
        onOpenChange={() => {}}
        candidates={CANDIDATES}
        onBuzz={async (target) => {
          calls.push(target);
        }}
      />
    );

    await user.click(screen.getByRole('radio', { name: /Select members/ }));
    const sendBtn = screen.getByRole('button', { name: 'Send Buzz' }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    const checkboxes = screen.getAllByRole('checkbox');
    await user.click(checkboxes[0]);
    await user.click(checkboxes[2]);
    expect(sendBtn.disabled).toBe(false);

    await user.click(sendBtn);
    expect(calls[1]).toEqual({ recipientIds: [JORDAN_ID, SAM_ID] });
  });

  it('BuzzReceipts reports open state and lists Acknowledged / Read / Not read rows on desktop and bottom sheet on mobile', async () => {
    const user = userEvent.setup();
    const openEvents: boolean[] = [];
    const buzzes: Buzz[] = [
      {
        id: 'b-1',
        conversationId: 'c-1',
        messageId: 'm-1',
        senderId: ALEX_ID,
        isAll: true,
        createdAt: '2026-12-04T09:05:00.000Z',
        recipients: [
          { userId: JORDAN_ID, isRead: true, acknowledgedAt: '2026-12-04T09:06:00.000Z' },
          { userId: MAYA_ID, isRead: true, acknowledgedAt: null },
          { userId: SAM_ID, isRead: false, acknowledgedAt: null },
        ],
      },
    ];
    const nameOf = (id: string) =>
      id === JORDAN_ID ? 'Jordan Lee' : id === MAYA_ID ? 'Maya Patel' : 'Sam Rivera';

    const { rerender } = render(
      <BuzzReceipts
        open={false}
        onOpenChange={(next) => openEvents.push(next)}
        buzzes={buzzes}
        loading={false}
        nameOf={nameOf}
        trigger={<button type="button">Urgent</button>}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Urgent' }));
    expect(openEvents).toEqual([true]);

    rerender(
      <BuzzReceipts
        open
        onOpenChange={(next) => openEvents.push(next)}
        buzzes={buzzes}
        loading={false}
        nameOf={nameOf}
        trigger={<button type="button">Urgent</button>}
      />
    );

    const popover = await screen.findByTestId('buzz-receipts-popover');
    expect(within(popover).getByText('1/3 acknowledged')).toBeTruthy();
    expect(within(popover).getByText('Jordan Lee')).toBeTruthy();
    expect(within(popover).getByText('Acknowledged')).toBeTruthy();
    expect(within(popover).getByText('Maya Patel')).toBeTruthy();
    expect(within(popover).getByText('Read')).toBeTruthy();
    expect(within(popover).getByText('Sam Rivera')).toBeTruthy();
    expect(within(popover).getByText('Not read')).toBeTruthy();

    await withMobileMedia(true, async () => {
      rerender(
        <BuzzReceipts
          open
          onOpenChange={(next) => openEvents.push(next)}
          buzzes={buzzes}
          loading={false}
          nameOf={nameOf}
          trigger={<button type="button">Urgent</button>}
        />
      );
      expect(await screen.findByTestId('buzz-receipts-sheet')).toBeTruthy();
    });
  });

  it('MessageBubble shows clickable Urgent marker for sender and static marker for recipient', async () => {
    const user = userEvent.setup();
    const openStates: Array<{ id: string; open: boolean }> = [];
    const buzzedMsg = makeMsg(1, {
      senderId: ALEX_ID,
      body: 'Urgent update',
      buzzedAt: '2026-12-04T09:05:00.000Z',
    });

    const { rerender } = wrap(
      <MessageBubble
        conversationId="c-1"
        conversationKind="channel"
        message={buzzedMsg}
        isSelf
        position="single"
        members={MEMBERS}
        timeZone="UTC"
        selfUserId={ALEX_ID}
        buzzes={[
          {
            id: 'b-1',
            conversationId: 'c-1',
            messageId: buzzedMsg.id,
            senderId: ALEX_ID,
            isAll: false,
            createdAt: '2026-12-04T09:05:00.000Z',
            recipients: [{ userId: JORDAN_ID, isRead: false, acknowledgedAt: null }],
          },
        ]}
        nameOf={(id) => (id === JORDAN_ID ? 'Jordan Lee' : 'Alex Morgan')}
        onBuzzReceiptsOpenChange={(id, open) => openStates.push({ id, open })}
      />
    );

    const urgentTrigger = screen.getByRole('button', { name: 'Urgent buzz receipts' });
    await user.click(urgentTrigger);
    expect(openStates).toEqual([{ id: buzzedMsg.id, open: true }]);
    expect(await screen.findByText('Not read')).toBeTruthy();

    rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <RuntimeProvider runtime={makeRuntime()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <MessageBubble
                conversationId="c-1"
                conversationKind="channel"
                message={{ ...buzzedMsg, senderId: JORDAN_ID }}
                isSelf={false}
                position="single"
                members={MEMBERS}
                timeZone="UTC"
                selfUserId={ALEX_ID}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expectAbsent(screen.queryByRole('button', { name: 'Urgent buzz receipts' }));
    expect(screen.getByTestId('urgent-marker').textContent).toContain('Urgent');
  });
});

describe('BuzzBanner & SystemMessageRow', () => {
  const pending: PendingBuzz[] = [
    {
      buzzId: 'bz-1',
      conversationId: 'c-1',
      messageId: 'msg-1',
      senderId: JORDAN_ID,
      preview: 'Please sign off before 5pm',
      createdAt: '2026-12-04T09:10:00.000Z',
    },
    {
      buzzId: 'bz-2',
      conversationId: 'c-1',
      messageId: 'msg-2',
      senderId: MAYA_ID,
      preview: 'Design freeze check',
      createdAt: '2026-12-04T09:12:00.000Z',
    },
  ];
  const nameOf = (id: string) => (id === JORDAN_ID ? 'Jordan Lee' : 'Maya Patel');

  it('renders rows with View and Got it buttons on desktop and collapses to count on 390px mobile', async () => {
    const user = userEvent.setup();
    const viewed: string[] = [];
    const acked: string[] = [];

    const view = render(
      <BuzzBanner
        pending={pending}
        nameOf={nameOf}
        onView={(id) => viewed.push(id)}
        onAcknowledge={(id) => acked.push(id)}
      />
    );

    expect(screen.getAllByTestId('buzz-banner-row')).toHaveLength(2);
    expect(screen.getByText(/Please sign off before 5pm/)).toBeTruthy();

    await user.click(screen.getAllByRole('button', { name: 'View' })[0]);
    await user.click(screen.getAllByRole('button', { name: 'Got it' })[1]);
    expect(viewed).toEqual(['msg-1']);
    expect(acked).toEqual(['msg-2']);

    view.unmount();

    await withMobileMedia(true, async () => {
      render(
        <BuzzBanner
          pending={pending}
          nameOf={nameOf}
          onView={(id) => viewed.push(id)}
          onAcknowledge={(id) => acked.push(id)}
        />
      );
      const toggle = screen.getByRole('button', { name: /2 urgent buzzes/ });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryAllByTestId('buzz-banner-row')).toHaveLength(0);

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getAllByTestId('buzz-banner-row')).toHaveLength(2);
    });
  });

  it('SystemMessageRow renders centered muted line without avatar or toolbar and splits bubble runs in MessageList', () => {
    const sysOnly = makeMsg(1, { kind: 'system', senderId: ALEX_ID, body: 'Sam Rivera joined the group' });
    const standalone = render(<SystemMessageRow message={sysOnly} />);
    expect(screen.getByTestId('system-message-row').textContent).toBe('Sam Rivera joined the group');
    expectAbsent(screen.queryByTestId('message-bubble'));
    expectAbsent(screen.queryByLabelText('React'));
    standalone.unmount();

    const m1 = makeMsg(1, { senderId: ALEX_ID, body: 'Before system' });
    const m2 = makeMsg(2, { senderId: ALEX_ID, kind: 'system', body: 'Sam Rivera left the group' });
    const m3 = makeMsg(3, { senderId: ALEX_ID, body: 'After system' });

    wrap(
      <MessageList
        conversationId="c-1"
        conversationKind="channel"
        log={{ messages: [m1, m2, m3], loadedSeq: 3, olderCursor: null, hasOlder: false, pending: [], loaded: true }}
        isLoading={false}
        isError={false}
        members={MEMBERS}
        usersById={USERS_BY_ID}
        currentUser={makeProfile(ALEX_ID, 'Alex Morgan')}
        loadingOlder={false}
        onLoadOlder={() => {}}
        onRetry={() => {}}
      />
    );

    expect(screen.getByTestId('system-message-row').textContent).toBe('Sam Rivera left the group');
    const bubbles = screen.getAllByTestId('message-bubble');
    expect(bubbles).toHaveLength(2);
    // System message splits the same-sender run into two separate single bubbles.
    expect(bubbles.map((b) => b.getAttribute('data-position'))).toEqual(['single', 'single']);
  });
});

describe('Composer mention cap', () => {
  it('stops offering the picker once 50 distinct mentions are picked; typing text still works', async () => {
    const user = userEvent.setup();
    const candidates: MentionCandidate[] = Array.from({ length: 51 }, (_, i) => ({
      userId: `0193b2c4-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
      displayName: `Buddy ${i + 1}`,
      isExternal: false,
    }));
    const sent: Array<{ body: string; mentions?: ComposerMentions }> = [];

    wrap(
      <Composer
        conversation={makeConv()}
        mentionCandidates={candidates}
        canMentionAll={false}
        onSend={async (body, _ids, mentions) => {
          sent.push({ body, mentions });
        }}
      />
    );

    const input = screen.getByLabelText('Message input') as HTMLInputElement;
    const pick = async (name: string) => {
      await user.type(input, '@');
      const listbox = await screen.findByRole('listbox', { name: 'Mention suggestions' });
      await user.click(within(listbox).getByText(name));
      await waitFor(() => expectAbsent(screen.queryByRole('listbox')));
    };

    for (let i = 1; i <= 50; i += 1) {
      await pick(`Buddy ${i}`);
    }
    expect(input.value.endsWith('@Buddy 50 ')).toBe(true);

    // At the cap the picker no longer opens; the typed @ stays plain text.
    await user.type(input, '@fin');
    expectAbsent(screen.queryByRole('listbox', { name: 'Mention suggestions' }));
    expect(input.value.endsWith('@Buddy 50 @fin')).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(sent).toHaveLength(1);
    expect(sent[0].mentions?.mentionUserIds).toHaveLength(50);
  }, 30000);
});
