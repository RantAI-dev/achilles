// W2-12 review fix: @GroupName chips render in thread replies and the thread root, not only in the
// main message list. Renders ThreadPanel with a group list from the transport.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import type { UserProfile } from '../../../types/achilles';
import { ThreadPanel } from '../ThreadPanel';

const ALEX_ID = '0193b2c4-0000-7000-8000-0000000000a1';
const JORDAN_ID = '0193b2c4-0000-7000-8000-0000000000a2';
const ENGINEERS_ID = '0193b2c4-0000-7000-8000-00000000e001';

afterEach(() => cleanup());

function profile(id: string, name: string): UserProfile {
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

function message(seq: number, over: Partial<Message> = {}): Message {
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
    mentionGroupIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
    card: null,
    system: null,
    ...over,
  } as Message;
}

/** A transport that answers the user-group list with one group and every other request with an empty page. */
function runtimeWithGroup(): RuntimeHandle {
  const transport = {
    async request<T>(req?: { path?: string }): Promise<T> {
      if (req?.path?.startsWith('/v1/user-groups')) {
        return {
          data: [{ id: ENGINEERS_ID, handle: 'engineers', name: 'engineer', description: '', memberCount: 3, createdAt: '2026-12-04T09:00:00.000Z', updatedAt: '2026-12-04T09:00:00.000Z' }],
          nextCursor: null,
        } as T;
      }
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
  } as unknown as RuntimeHandle;
}

const MEMBERS: Member[] = [
  { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 5 },
];
const USERS_BY_ID = new Map<string, UserProfile>([
  [ALEX_ID, profile(ALEX_ID, 'Alex Morgan')],
  [JORDAN_ID, profile(JORDAN_ID, 'Jordan Lee')],
]);

describe('W2-12: group chips in thread replies', () => {
  it('renders the @GroupName chip on the thread root and on a reply', async () => {
    const root = message(1, {
      replyCount: 1,
      lastReplyAt: '2026-12-04T09:05:00.000Z',
      body: 'ping @engineer on the root',
      mentionGroupIds: [ENGINEERS_ID],
    });
    const reply = message(2, {
      threadRootId: root.id,
      senderId: ALEX_ID,
      body: 'ping @engineer in the reply',
      mentionGroupIds: [ENGINEERS_ID],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <RuntimeProvider runtime={runtimeWithGroup()}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
              <ThreadPanel
                conversationId="c-1"
                conversationKind="channel"
                root={root}
                replies={[reply]}
                loading={false}
                hasOlder={false}
                onLoadOlder={() => {}}
                onClose={() => {}}
                members={MEMBERS}
                usersById={USERS_BY_ID}
                currentUser={profile(ALEX_ID, 'Alex Morgan')}
                isGuest={false}
                renderComposer={() => null}
              />
            </AccessProvider>
          </RuntimeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    await waitFor(() => {
      const chips = container.querySelectorAll(`[data-mention="group:${ENGINEERS_ID}"]`);
      expect(chips.length).toBe(2);
    });
    const chips = container.querySelectorAll(`[data-mention="group:${ENGINEERS_ID}"]`);
    for (const chip of Array.from(chips)) {
      expect(chip.textContent).toBe('@engineer');
      expect(chip.getAttribute('data-mention-group')).toBe('true');
    }
  });
});
