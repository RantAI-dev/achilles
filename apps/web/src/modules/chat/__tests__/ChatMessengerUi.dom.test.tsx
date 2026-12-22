import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import { AchillesProvider } from '../../../store/AchillesContext';
import { useUiStore } from '../../../store/uiStore';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { ChatModule } from '../ChatModule';
import { asPhone } from './asPhone';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { ConversationHeader } from '../ConversationHeader';
import { EmptyRoomPane } from '../EmptyRoomPane';
import { MessageList } from '../MessageList';
import { chatNav } from '../state/chatNav';
import { ChatSyncProvider } from '../state/useChat';
import type { UserProfile } from '../../../types/achilles';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;

function mountDemoChat() {
  const demo = createDemoRuntime();
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    demo
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate
          runtime={runtime}
          navigate={() => {}}
          location={{ pathname: '/chat', search: '' }}
        >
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

function makeRuntime(
  handler: (req: TransportRequest) => Promise<unknown> | unknown,
  external?: FetchLike
): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      return (await handler(req)) as T;
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () =>
        external ?? (async () => new Response(new Blob(['img'], { type: 'image/png' }), { status: 200 })),
    },
    setActingUser() {},
    resetDemo() {},
  };
}

let restoreWidth = () => {};
afterEach(() => restoreWidth());

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((r) => setTimeout(r, 20));
});

describe('Chat messenger UI behaviours', () => {
  it(
    'starts in the empty state without auto-selecting and closes a room on Back',
    async () => {
      restoreWidth = asPhone();
      const user = userEvent.setup();
      mountDemoChat();

      expect(await screen.findByText('Select a conversation')).toBeTruthy();
      // The list's own button and the empty pane's.
      expect(screen.getAllByRole('button', { name: /New chat/ })).toHaveLength(2);
      expect(screen.getByRole('button', { name: /Send document/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Add contact/ })).toBeTruthy();

      await user.click(await screen.findByRole('button', { name: /Product Team/ }));
      expect(await screen.findByRole('heading', { level: 1, name: 'Product Team' })).toBeTruthy();
      expect(chatNav.getSnapshot().activeConversationId).not.toBeNull();

      await user.click(screen.getByRole('button', { name: 'Back to conversations' }));
      expect(await screen.findByText('Select a conversation')).toBeTruthy();
      expect(chatNav.getSnapshot().activeConversationId).toBeNull();
    },
    15_000
  );

  it(
    'closes a room on Esc when no dialog is open, and skips Esc while a dialog is open',
    async () => {
      const user = userEvent.setup();
      mountDemoChat();

      await user.click(await screen.findByRole('button', { name: /Product Team/ }));
      await screen.findByRole('heading', { level: 1, name: 'Product Team' });
      // The Details button opens the panel; its Add members button opens the dialog.
      await user.click(screen.getByRole('button', { name: 'Details' }));
      await user.click(await screen.findByRole('button', { name: 'Add members' }));
      expect(await screen.findByRole('dialog')).toBeTruthy();

      fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Escape' });
      expect(chatNav.getSnapshot().activeConversationId).not.toBeNull();

      await user.click(screen.getByRole('button', { name: 'Close dialog' }));
      await waitFor(() => expectAbsent(screen.queryByRole('dialog')));

      // Escape closes the side panel first, then the room.
      fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Escape' });
      expect(chatNav.getSnapshot().groupInfoOpen).toBe(false);
      expect(chatNav.getSnapshot().activeConversationId).not.toBeNull();
      fireEvent.keyDown(screen.getByLabelText('Message input'), { key: 'Escape' });
      expect(await screen.findByText('Select a conversation')).toBeTruthy();
      expect(chatNav.getSnapshot().activeConversationId).toBeNull();
    },
    15_000
  );

  it('EmptyRoomPane hides New chat and Add contact for guests, and Send document picks files and selects a conversation', async () => {
    const user = userEvent.setup();
    const sentDocs: Array<{ id: string; names: string[] }> = [];
    const convs = [makeConv({ id: 'c-1', name: 'General' }), makeConv({ id: 'c-2', name: 'Design' })];

    const guestView = render(
      <TooltipProvider>
        <EmptyRoomPane
          conversations={convs}
          usersById={new Map()}
          isGuest
          canAccessContacts={false}
          onNewChat={() => {}}
          onSendDocument={(id, files) => sentDocs.push({ id, names: files.map((f) => f.name) })}
          onAddContact={() => {}}
        />
      </TooltipProvider>
    );

    expectAbsent(screen.queryByRole('button', { name: /New chat/ }));
    expectAbsent(screen.queryByRole('button', { name: /Add contact/ }));
    expect(screen.getByRole('button', { name: /Send document/ })).toBeTruthy();

    const file = new File(['hello'], 'brief.pdf', { type: 'application/pdf' });
    await user.upload(screen.getByLabelText('Choose document files'), file);
    const picker = await screen.findByRole('dialog');
    await user.click(within(picker).getByRole('button', { name: /Design/ }));

    expect(sentDocs).toEqual([{ id: 'c-2', names: ['brief.pdf'] }]);
    guestView.unmount();

    // Also verify Add contact switches activeModule to contacts on EmptyRoomPane inside ChatModule.
    mountDemoChat();
    await screen.findByText('Select a conversation');
    await user.click(screen.getByRole('button', { name: /Add contact/ }));
    expect(useUiStore.getState().activeModule).toBe('contacts');
  });

  it('ConversationHeader renders Leave group menu with confirm dialog only when onLeave is passed for a channel', async () => {
    const user = userEvent.setup();
    let leftCount = 0;

    const { rerender } = render(
      <TooltipProvider>
        <ConversationHeader
          conversation={makeConv({ kind: 'channel', name: 'Engineering' })}
                    usersById={new Map()}
          onBack={() => {}}
          onOpenGroupInfo={() => {}}
          onLeave={() => {
            leftCount += 1;
          }}
        />
      </TooltipProvider>
    );

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByText('Leave group'));
    const confirmDialog = await screen.findByRole('dialog');
    await user.click(within(confirmDialog).getByRole('button', { name: 'Leave group' }));
    expect(leftCount).toBe(1);

    // A DM keeps the menu for Details, without leaving.
    rerender(
      <TooltipProvider>
        <ConversationHeader
          conversation={makeConv({ kind: 'dm', name: null, peer: { userId: JORDAN_ID, displayName: 'Jordan' } })}
                    usersById={new Map()}
          onBack={() => {}}
          onOpenGroupInfo={() => {}}
          onLeave={() => {}}
        />
      </TooltipProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    expect(await screen.findByRole('menuitem', { name: 'Details' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Leave group' }) === null).toBe(true);
  });

  it('ChatSidebarSection renders preview, time, and 99+ unread badge', async () => {
    const today = new Date().toISOString();
    const convs: Conversation[] = [
      makeConv({
        id: 'c-ch',
        kind: 'channel',
        name: 'Launch',
        unreadCount: 120,
        lastMessageAt: today,
        lastMessage: {
          id: 'm1',
          seq: 10,
          senderId: JORDAN_ID,
          senderDisplayName: 'Jordan Lee',
          body: 'Build is green',
          attachmentCount: 0,
          createdAt: today,
          threadRootId: null,
          kind: 'text',
        },
      }),
      makeConv({
        id: 'c-dm',
        kind: 'dm',
        name: null,
        peer: { userId: JORDAN_ID, displayName: 'Jordan Lee' },
        unreadCount: 0,
        lastMessageAt: today,
        lastMessage: {
          id: 'm2',
          seq: 4,
          senderId: ALEX_ID,
          senderDisplayName: 'Alex Morgan',
          body: '',
          attachmentCount: 2,
          attachmentPreview: 'Sent 2 files',
          createdAt: today,
          threadRootId: null,
          kind: 'text',
        },
      }),
    ];

    const runtime = makeRuntime((req) => {
      if (req.method === 'GET' && req.path.startsWith('/v1/conversations')) {
        return { data: convs, nextCursor: null };
      }
      return { data: [], nextCursor: null };
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider
              config={{ mode: 'api', hybrid: false }}
              capabilities={['chat']}
              migrated={['chat']}
            >
              <AchillesProvider dataSource={seedWorkspaceDataSource}>
                <ChatSidebarSection />
              </AchillesProvider>
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expect(await screen.findByText('Jordan: Build is green')).toBeTruthy();
    expect(screen.getByText('99+')).toBeTruthy();
    expect(screen.getByText('You: Sent 2 files')).toBeTruthy();
  });

  it('MessageList groups bubbles with Lark corners, read receipts, safe links, and image thumbnails', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const members: Member[] = [
      { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 3 },
      { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 2 },
    ];
    const messages: Message[] = [
      {
        id: 'm1',
        conversationId: 'c-1',
        seq: 1,
        senderId: JORDAN_ID,
        kind: 'text',
        body: 'Check https://example.com/docs for specs.',
        attachments: [],
        createdAt: '2026-12-04T09:00:00.000Z',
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
      },
      {
        id: 'm2',
        conversationId: 'c-1',
        seq: 2,
        senderId: ALEX_ID,
        kind: 'text',
        body: 'First own message',
        attachments: [],
        createdAt: '2026-12-04T09:01:00.000Z',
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
      },
      {
        id: 'm3',
        conversationId: 'c-1',
        seq: 3,
        senderId: ALEX_ID,
        kind: 'text',
        body: 'Second own message',
        attachments: [
          {
            blobId: 'b-img',
            filename: 'diagram.png',
            contentType: 'image/png',
            sizeBytes: 1200,
          },
        ],
        createdAt: '2026-12-04T09:02:00.000Z',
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
      },
    ];

    // Mock createObjectURL in happy-dom if missing.
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-diagram';
    URL.revokeObjectURL = () => {};

    try {
      const runtime = makeRuntime((req) => {
        if (req.path === '/v1/conversations/c-1/attachments/b-img/download') {
          return {
            blob: { id: 'b-img', filename: 'diagram.png', contentType: 'image/png', sizeBytes: 1200, status: 'ready' },
            download: { url: 'https://blobs.example/diagram.png', expiresAt: '2026-12-04T10:00:00.000Z' },
          };
        }
        return { data: [], nextCursor: null };
      });

      const usersById = new Map<string, UserProfile>([
        [ALEX_ID, makeProfile(ALEX_ID, 'Alex Morgan')],
        [JORDAN_ID, makeProfile(JORDAN_ID, 'Jordan Lee')],
      ]);

      render(
        <QueryClientProvider client={qc}>
          <TooltipProvider>
            <RuntimeProvider runtime={runtime}>
              <AccessProvider
                config={{ mode: 'api', hybrid: false }}
                capabilities={['chat']}
                migrated={['chat']}
              >
                <MessageList
                  conversationId="c-1"
                  conversationKind="channel"
                  log={{ messages, loadedSeq: 3, olderCursor: null, hasOlder: false, pending: [], loaded: true }}
                  isLoading={false}
                  isError={false}
                  members={members}
                  usersById={usersById}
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

      // Link auto-detected safely.
      const link = screen.getByRole('link', { name: 'https://example.com/docs' }) as HTMLAnchorElement;
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');

      // Bubble positions (single, first, last) and read indicators.
      const bubbles = screen.getAllByTestId('message-bubble');
      expect(bubbles.map((b) => b.getAttribute('data-position'))).toEqual(['single', 'first', 'last']);
      expect(screen.getByLabelText('Read by 1 of 1')).toBeTruthy();
      expect(screen.getByLabelText('Read by 0 of 1')).toBeTruthy();

      // W2-1 PR2 turned the hover actions on: every bubble carries a react button.
      expect(screen.getAllByLabelText('React')).toHaveLength(bubbles.length);

      // Image thumbnail rendered via presigned download flow.
      const img = (await screen.findByAltText('diagram.png')) as HTMLImageElement;
      expect(img.getAttribute('src')).toBe('blob:mock-diagram');
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
