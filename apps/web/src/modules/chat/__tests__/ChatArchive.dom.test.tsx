import { afterEach, describe, expect, it } from 'bun:test';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation, Member } from '../../../api/clients/chat';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { ArchivedComposerNotice, ArchivedRoomBanner, RoomArchivedProvider } from '../ArchivedRoom';
import { ChatModule } from '../ChatModule';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { ConversationHeader } from '../ConversationHeader';
import { PendingMessageBubble } from '../PendingMessageBubble';
import { canArchiveGroup } from '../groupPermissions';
import { MessageHoverToolbar } from '../MessageHoverToolbar';
import { ReactionBar } from '../ReactionBar';
import { chatNav } from '../state/chatNav';
import type { PendingMessage } from '../state/messageLog';
import { ChatSyncProvider } from '../state/useChat';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const CHRIS_ID = usersFixture[3].id;
const CHRIS_NAME = usersFixture[3].name;
const GROUP_ID = 'c-archive-1';
const GROUP_NAME = 'Product Team';
const ARCHIVED_AT = '2026-12-04T09:00:00.000Z';

function makeConv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id: GROUP_ID,
    kind: 'channel',
    name: GROUP_NAME,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    archivedBy: null,
    ...over,
  };
}

function person(userId: string, displayName: string, over: Partial<Member> = {}): Member {
  return {
    userId,
    displayName,
    isGuest: false,
    isExternal: false,
    isActive: true,
    lastReadSeq: 0,
    role: 'member',
    ...over,
  } as Member;
}

// ---------------------------------------------------------------------------------------------
// Header menu: visibility by role, the confirm flow and the unarchive path.
// ---------------------------------------------------------------------------------------------

const USERS_BY_ID = new Map<string, UserProfile>();

function renderHeader(
  conv: Conversation,
  canArchive: boolean,
  handlers: { onArchive?: () => Promise<boolean> | void; onUnarchive?: () => void } = {},
  membersLoaded = true
) {
  return render(
    <TooltipProvider>
      <ConversationHeader
        conversation={conv}
        usersById={USERS_BY_ID}
        onBack={() => {}}
        onOpenGroupInfo={() => {}}
        members={[]}
        membersLoaded={membersLoaded}
        currentUserId={ALEX_ID}
        onLeave={() => {}}
        canArchive={canArchive}
        onArchive={handlers.onArchive}
        onUnarchive={handlers.onUnarchive}
      />
    </TooltipProvider>
  );
}

async function menuLabels(user: ReturnType<typeof userEvent.setup>): Promise<string[] | null> {
  const trigger = screen.queryByRole('button', { name: 'Conversation options' });
  if (!trigger) return null;
  await user.click(trigger);
  const labels = (await screen.findAllByRole('menuitem')).map((item) => item.textContent ?? '');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  return labels;
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((r) => setTimeout(r, 20));
});

const ARCHIVE_ROLE_CASES: Array<{ who: string; input: Parameters<typeof canArchiveGroup>[0]; expected: boolean }> = [
  { who: 'channel owner', input: { kind: 'channel', callerRole: 'owner', orgRole: 'member', sameOrg: true }, expected: true },
  { who: 'channel admin', input: { kind: 'channel', callerRole: 'admin', orgRole: 'member', sameOrg: true }, expected: true },
  { who: 'org admin, plain member row', input: { kind: 'channel', callerRole: 'member', orgRole: 'admin', sameOrg: true }, expected: true },
  { who: 'org owner, plain member row', input: { kind: 'channel', callerRole: 'member', orgRole: 'owner', sameOrg: true }, expected: true },
  { who: 'plain member', input: { kind: 'channel', callerRole: 'member', orgRole: 'member', sameOrg: true }, expected: false },
  { who: 'guest', input: { kind: 'channel', callerRole: 'member', orgRole: 'guest', sameOrg: true }, expected: false },
  { who: 'DM', input: { kind: 'dm', callerRole: 'owner', orgRole: 'owner', sameOrg: true }, expected: false },
  { who: 'ext DM', input: { kind: 'ext_dm', callerRole: undefined, orgRole: 'owner', sameOrg: true }, expected: false },
];

describe('Archive group menu', () => {
  // One case per test: each case opens the menu once, so a slow machine cannot push all eight past the
  // 5 s test timeout, and a timeout cannot leave one case's menu open for the next.
  it.each(ARCHIVE_ROLE_CASES)('offers Archive only by the role table: $who', async (c) => {
    const user = userEvent.setup();
    renderHeader(makeConv(), canArchiveGroup(c.input));
    const labels = await menuLabels(user);
    if (c.expected) {
      expect(labels, c.who).toContain('Archive group');
    } else {
      expect(labels, c.who).not.toContain('Archive group');
    }
  });

  it('offers only Details in a DM', async () => {
    const user = userEvent.setup();
    renderHeader(makeConv({ kind: 'dm', name: null, peer: null }), false);
    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Details']);
  });

  it('asks before archiving and archives only on confirm', async () => {
    const user = userEvent.setup();
    let archived = 0;
    renderHeader(makeConv(), true, {
      onArchive: () => {
        archived += 1;
      },
    });

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive group' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(
        'Archive this group? Nobody can send, react or pin until it is unarchived. Members can still read it.'
      )
    ).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(archived).toBe(0);

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive group' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive group' }));
    expect(archived).toBe(1);
  });

  it('keeps Archive disabled until the roster has loaded', async () => {
    const user = userEvent.setup();
    let archived = 0;
    renderHeader(makeConv(), true, {
      onArchive: () => {
        archived += 1;
      },
    }, false);

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    const item = await screen.findByRole('menuitem', { name: 'Archive group' });
    expect(item.getAttribute('aria-disabled') ?? item.getAttribute('data-disabled')).not.toBeNull();
    await user.click(item);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(archived).toBe(0);
  });

  it('keeps the confirm dialog open with its buttons disabled until the archive request settles', async () => {
    const user = userEvent.setup();
    let finish!: (ok: boolean) => void;
    renderHeader(makeConv(), true, {
      onArchive: () => new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    });

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive group' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Archive group' }));

    expect((within(dialog).getByRole('button', { name: 'Archive group' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      finish(true);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the confirm dialog open and usable after a failed archive', async () => {
    const user = userEvent.setup();
    renderHeader(makeConv(), true, { onArchive: async () => false });

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive group' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Archive group' }));

    await waitFor(() =>
      expect((within(dialog).getByRole('button', { name: 'Archive group' }) as HTMLButtonElement).disabled).toBe(false)
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows Unarchive on an archived group and runs it without a confirm dialog', async () => {
    const user = userEvent.setup();
    let unarchived = 0;
    renderHeader(makeConv({ archivedAt: ARCHIVED_AT, archivedBy: CHRIS_ID }), true, {
      onUnarchive: () => (unarchived += 1),
    });

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    expect(await screen.findByRole('menuitem', { name: 'Unarchive group' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Archive group' })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: 'Unarchive group' }));

    expect(unarchived).toBe(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Banner, read-only composer and the actions an archived room hides.
// ---------------------------------------------------------------------------------------------

describe('Archived room', () => {
  it('names the archiver in the banner', () => {
    render(
      <ArchivedRoomBanner
        conversation={makeConv({ archivedAt: ARCHIVED_AT, archivedBy: CHRIS_ID })}
        members={[person(CHRIS_ID, CHRIS_NAME, { role: 'admin' })]}
        usersById={USERS_BY_ID}
      />
    );
    const banner = screen.getByTestId('archived-room-banner');
    expect(banner.textContent).toContain(`This group was archived by ${CHRIS_NAME} on `);
  });

  it('says the system archived it when no person did', () => {
    render(
      <ArchivedRoomBanner
        conversation={makeConv({ archivedAt: ARCHIVED_AT, archivedBy: null })}
        members={[]}
        usersById={USERS_BY_ID}
      />
    );
    expect(screen.getByTestId('archived-room-banner').textContent).toContain(
      'This group was archived automatically after its last member left, on '
    );
  });

  it('renders no banner for an active group', () => {
    const { container } = render(
      <ArchivedRoomBanner conversation={makeConv()} members={[]} usersById={USERS_BY_ID} />
    );
    expect(container.textContent).toBe('');
  });

  it('replaces the composer with a read-only notice', () => {
    render(<ArchivedComposerNotice />);
    expect(screen.getByTestId('archived-composer-notice').textContent).toContain('This group is archived');
  });

  it('disables reaction chips and offers no hover actions inside an archived room', () => {
    const reactions = [{ emoji: '👍', count: 1, userIds: [ALEX_ID] }];
    const hover = (
      <MessageHoverToolbar
        isSelf
        canReply
        canPin
        canBuzz
        onReply={() => {}}
        onPin={() => {}}
        onBuzz={() => {}}
        onSelectEmoji={() => {}}
      />
    );
    const bar = (
      <ReactionBar reactions={reactions} selfUserId={ALEX_ID} onToggle={() => {}} />
    );

    const open = render(
      <TooltipProvider>
        <RoomArchivedProvider archived={false}>
          {hover}
          {bar}
        </RoomArchivedProvider>
      </TooltipProvider>
    );
    expect(screen.getByRole('button', { name: 'Pin message' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Buzz' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reply in thread' })).toBeTruthy();
    expect((screen.getByRole('button', { name: /👍 1/ }) as HTMLButtonElement).disabled).toBe(false);
    open.unmount();

    render(
      <TooltipProvider>
        <RoomArchivedProvider archived>
          {hover}
          {bar}
        </RoomArchivedProvider>
      </TooltipProvider>
    );
    expect(screen.queryByRole('button', { name: 'Pin message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Buzz' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reply in thread' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'React' })).toBeNull();
    expect((screen.getByRole('button', { name: /👍 1/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Room on the client: a mocked /v1/conversations answers from `state`, everything else goes to the demo.
// ---------------------------------------------------------------------------------------------

interface ArchiveState {
  conv: Conversation;
  members: Member[];
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message, requestId: 'req-test' } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Serves the chat conversation routes from `state` so the room can be archived, unarchived and
 * refused without the server. `onSend` lets a test decide what a message write answers.
 */
function mountRoom(state: ArchiveState, onSend: () => Response) {
  const demo = createDemoRuntime();
  const innerFetch = demo.fetch;
  const calls: Array<{ method: string; path: string }> = [];

  const routedFetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, 'http://local.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (!url.pathname.startsWith('/v1/conversations')) return innerFetch(input, init);
      calls.push({ method, path: url.pathname });

      const base = `/v1/conversations/${GROUP_ID}`;
      if (method === 'GET' && url.pathname === '/v1/conversations') {
        return jsonResponse({ data: [state.conv], nextCursor: null });
      }
      if (method === 'GET' && url.pathname === base) return jsonResponse(state.conv);
      if (method === 'GET' && url.pathname === `${base}/members`) {
        return jsonResponse({ data: state.members, nextCursor: null });
      }
      if (method === 'GET' && url.pathname === `${base}/messages`) {
        return jsonResponse({ data: [], nextCursor: null });
      }
      if (method === 'POST' && url.pathname === `${base}/archive`) {
        state.conv = { ...state.conv, archivedAt: ARCHIVED_AT, archivedBy: ALEX_ID };
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && url.pathname === `${base}/unarchive`) {
        state.conv = { ...state.conv, archivedAt: null, archivedBy: null };
        return new Response(null, { status: 204 });
      }
      if (method === 'POST' && url.pathname === `${base}/messages`) return onSend();
      if (method === 'PUT' && url.pathname === `${base}/read`) {
        return jsonResponse({ lastReadSeq: 0, unreadCount: 0 });
      }
      return jsonResponse({ data: [], nextCursor: null });
    },
    { setActingUser: (id: string) => innerFetch.setActingUser(id), reset: () => innerFetch.reset() }
  );

  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    { ...demo, fetch: routedFetch }
  );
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
  return { calls };
}

function roster(): Member[] {
  return [
    person(ALEX_ID, usersFixture[0].name, { role: 'owner' }),
    person(JORDAN_ID, usersFixture[1].name),
    person(CHRIS_ID, CHRIS_NAME, { role: 'admin' }),
  ];
}

async function openRoom(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: new RegExp(GROUP_NAME) }));
}

describe('Pending message in an archived room', () => {
  const failed: PendingMessage = {
    key: 'pending-1',
    body: 'Sent just before the archive',
    attachmentIds: [],
    status: 'failed',
    retryable: true,
  };

  it('offers Retry for a failed message in an active room', () => {
    render(
      <RoomArchivedProvider archived={false}>
        <PendingMessageBubble pending={failed} onRetry={() => {}} />
      </RoomArchivedProvider>
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('hides Retry for a failed message in an archived room and keeps the failure label', () => {
    render(
      <RoomArchivedProvider archived={true}>
        <PendingMessageBubble pending={failed} onRetry={() => {}} />
      </RoomArchivedProvider>
    );
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByText('Failed to send')).toBeTruthy();
  });
});

describe('Archived room in the chat module', () => {
  it('shows the banner and no composer for an archived group', async () => {
    const user = userEvent.setup();
    mountRoom(
      { conv: makeConv({ archivedAt: ARCHIVED_AT, archivedBy: CHRIS_ID }), members: roster() },
      () => jsonResponse({}, 201)
    );
    await openRoom(user);

    expect(await screen.findByTestId('archived-room-banner')).toBeTruthy();
    expect(screen.getByTestId('archived-room-banner').textContent).toContain(
      `This group was archived by ${CHRIS_NAME}`
    );
    expect(screen.getByTestId('archived-composer-notice')).toBeTruthy();
    expect(screen.queryByLabelText('Message input')).toBeNull();
  });

  it('keeps the composer and no banner for an active group', async () => {
    const user = userEvent.setup();
    mountRoom({ conv: makeConv(), members: roster() }, () => jsonResponse({}, 201));
    await openRoom(user);

    expect(await screen.findByLabelText('Message input')).toBeTruthy();
    expect(screen.queryByTestId('archived-room-banner')).toBeNull();
  });

  it('marks archived groups in the conversation list', async () => {
    mountRoom(
      { conv: makeConv({ archivedAt: ARCHIVED_AT, archivedBy: null }), members: roster() },
      () => jsonResponse({}, 201)
    );
    const row = await screen.findByRole('button', { name: new RegExp(GROUP_NAME) });
    expect(within(row).getByText('Archived')).toBeTruthy();
  });

  it('archives from the room menu after confirming, and shows the banner afterwards', async () => {
    const user = userEvent.setup();
    const state: ArchiveState = { conv: makeConv(), members: roster() };
    const { calls } = mountRoom(state, () => jsonResponse({}, 201));
    await openRoom(user);

    await user.click(await screen.findByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Archive group' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive group' }));

    expect(await screen.findByTestId('archived-room-banner')).toBeTruthy();
    expect(screen.getByTestId('archived-composer-notice')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST' && c.path === `/v1/conversations/${GROUP_ID}/archive`)).toBe(true);
  });

  it('refetches the group when a send is refused with conversation_archived', async () => {
    const user = userEvent.setup();
    const state: ArchiveState = { conv: makeConv(), members: roster() };
    const { calls } = mountRoom(state, () => {
      // Another owner archives the group just before this send lands.
      state.conv = { ...state.conv, archivedAt: ARCHIVED_AT, archivedBy: CHRIS_ID };
      return errorResponse(409, 'conversation_archived', 'This group is archived.');
    });
    await openRoom(user);

    const input = await screen.findByLabelText('Message input');
    await user.type(input, 'Sent into a group that was just archived');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByTestId('archived-room-banner')).toBeTruthy();
    expect(screen.getByTestId('archived-composer-notice')).toBeTruthy();
    const listFetches = calls.filter((c) => c.method === 'GET' && c.path === '/v1/conversations');
    expect(listFetches.length).toBeGreaterThanOrEqual(2);
  });

  it('hides Add members in an archived group, and the members dialog cannot open', async () => {
    const user = userEvent.setup();
    mountRoom(
      { conv: makeConv({ archivedAt: ARCHIVED_AT, archivedBy: CHRIS_ID }), members: roster() },
      () => jsonResponse({}, 201)
    );
    await openRoom(user);
    await user.click(await screen.findByRole('button', { name: 'Details' }));
    expect(await screen.findByRole('list', { name: 'Members' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add members' })).toBeNull();

    act(() => chatNav.openMembersDialog());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => chatNav.reset());
  });
});
