// The thread panel lays its root and replies out like the main timeline (Telegram-style bubbles).
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { RoomArchivedProvider } from '../ArchivedRoom';
import { ThreadPanel } from '../ThreadPanel';

const ME = 'u-me';
const ALICE = 'u-alice';

afterEach(() => {
  cleanup();
  resetAllStores();
});

function profile(id: string, name: string): UserProfile {
  return {
    id,
    name,
    initials: name.slice(0, 2).toUpperCase(),
    role: '',
    orgRole: 'member' as UserProfile['orgRole'],
    departmentId: '',
    departmentName: '',
    email: '',
    timezone: 'UTC',
    workingHours: '',
    status: 'online' as UserProfile['status'],
    avatarColor: '#4a9ee0',
  };
}

function msg(seq: number, senderId: string, body: string, over: Partial<Message> = {}): Message {
  return {
    id: `m${seq}`,
    conversationId: 'c1',
    seq,
    senderId,
    kind: 'text',
    body,
    attachments: [],
    createdAt: `2026-12-04T08:${String(30 + seq)}:00.000Z`,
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
  } as Message;
}

const transport = {
  async request<T>(): Promise<T> {
    return { data: [], nextCursor: null } as T;
  },
};
const runtime = {
  router: { auth: transport, forFeature: () => transport, external: () => async () => new Response(null, { status: 200 }) },
  setActingUser() {},
  resetDemo() {},
} as unknown as RuntimeHandle;

const member = (userId: string, name: string): Member => ({
  userId,
  displayName: name,
  hiddenThroughSeq: null,
  isActive: true,
  isExternal: false,
  isGuest: false,
  lastReadSeq: 0,
  role: 'member',
});

describe('thread panel bubble layout', () => {
  it('shows the time inside each bubble and the name inside the first bubble of a run', () => {
    const root = msg(1, ALICE, 'Root question', { replyCount: 3 });
    const replies = [
      msg(2, ALICE, 'First reply', { threadRootId: 'm1' }),
      msg(3, ALICE, 'Second reply', { threadRootId: 'm1' }),
      msg(4, ME, 'My reply', { threadRootId: 'm1' }),
    ];
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TooltipProvider>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <RoomArchivedProvider archived={false}>
                <ThreadPanel
                  conversationId="c1"
                  conversationKind="channel"
                  root={root}
                  replies={replies}
                  loading={false}
                  hasOlder={false}
                  onLoadOlder={() => {}}
                  onClose={() => {}}
                  members={[member(ALICE, 'Alice Chen'), member(ME, 'Me')]}
                  usersById={new Map([[ALICE, profile(ALICE, 'Alice Chen')], [ME, profile(ME, 'Me')]])}
                  currentUser={profile(ME, 'Me')}
                  isGuest={false}
                />
              </RoomArchivedProvider>
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    const bubbles = screen.getAllByTestId('message-bubble');
    expect(bubbles).toHaveLength(4);
    // Every bubble, root included, carries its own time in the corner.
    expect(screen.getAllByTestId('bubble-stamp')).toHaveLength(4);
    for (const b of bubbles) expect(within(b).getByTestId('bubble-stamp')).toBeTruthy();
    // The root is its own run: its name sits in it. Of Alice's two replies only the first names her.
    expect(within(bubbles[0]).getByText('Alice Chen')).toBeTruthy();
    expect(within(bubbles[1]).getByText('Alice Chen')).toBeTruthy();
    expectAbsent(within(bubbles[2]).queryByText('Alice Chen'));
    // The avatar sits under the run's last bubble, not above the thread.
    expect(document.querySelectorAll('[data-message-id="m3"] .user-avatar')).toHaveLength(1);
    expect(document.querySelectorAll('[data-message-id="m2"] .user-avatar')).toHaveLength(0);
    // Own reply carries read ticks inside its bubble.
    expect(within(bubbles[3]).getByLabelText(/Read by/)).toBeTruthy();
  });
});
