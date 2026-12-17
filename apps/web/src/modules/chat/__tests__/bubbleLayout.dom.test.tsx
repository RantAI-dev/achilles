import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ConversationKind, Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { MessageRunView } from '../MessageRunView';
import { RoomArchivedProvider } from '../ArchivedRoom';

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

const member = (userId: string, lastReadSeq: number): Member => ({
  userId,
  displayName: userId === 'u-alice' ? 'Alice Chen' : userId,
  hiddenThroughSeq: null,
  isActive: true,
  isExternal: false,
  isGuest: false,
  lastReadSeq,
  role: 'member',
});

const alice: UserProfile = {
  id: 'u-alice',
  name: 'Alice Chen',
  initials: 'AC',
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

function renderRun(kind: ConversationKind, isSelf: boolean, members: Member[], otherSenderId = 'u-alice') {
  const senderId = isSelf ? 'u-me' : otherSenderId;
  const run = {
    senderId,
    isSelf,
    messages: [
      makeMsg('m1', { seq: 1, senderId, body: 'First line' }),
      makeMsg('m2', { seq: 2, senderId, body: 'Second line' }),
    ],
  };
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RuntimeProvider runtime={makeRuntime()}>
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <TooltipProvider>
            <RoomArchivedProvider archived={false}>
              <MessageRunView
                conversationId="c1"
                conversationKind={kind}
                run={run}
                members={members}
                membersById={new Map(members.map((m) => [m.userId, m]))}
                usersById={new Map([['u-alice', alice]])}
                timeZone="UTC"
                selfUserId="u-me"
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

describe('bubbles laid out like WhatsApp and Telegram', () => {
  it('puts the name in a group run\'s first bubble, the time in every bubble and the avatar under the last', () => {
    renderRun('channel', false, [member('u-alice', 0), member('u-me', 2)]);
    const [first, second] = screen.getAllByTestId('message-bubble');
    expect(within(first).getByText('Alice Chen')).toBeTruthy();
    expect(within(second).queryByText('Alice Chen') === null).toBe(true);
    expect(screen.getAllByTestId('bubble-stamp')).toHaveLength(2);
    const rows = document.querySelectorAll('[data-message-id]');
    expect(rows[0].querySelector('.user-avatar') === null).toBe(true);
    expect(rows[1].querySelector('.user-avatar') === null).toBe(false);
  });

  it('lets a long unbroken sender name wrap inside the bubble instead of spilling out', () => {
    const long = 'A'.repeat(60);
    renderRun('channel', false, [{ ...member('u-long', 0), displayName: long }, member('u-me', 2)], 'u-long');
    const [first] = screen.getAllByTestId('message-bubble');
    const name = within(first).getByText(long);
    expect(name.className).toContain('min-w-0');
    expect(name.className).toContain('[overflow-wrap:anywhere]');
  });

  it('leaves the name out of a direct message, where the header already names the person', () => {
    renderRun('dm', false, [member('u-alice', 0), member('u-me', 2)]);
    expect(screen.queryByText('Alice Chen') === null).toBe(true);
    expect(screen.getAllByTestId('bubble-stamp')).toHaveLength(2);
  });

  it('shows read ticks inside each own bubble', () => {
    renderRun('channel', true, [member('u-me', 2), member('u-alice', 1)]);
    const [first, second] = screen.getAllByTestId('message-bubble');
    expect(within(first).getByLabelText('Read by 1 of 1')).toBeTruthy();
    expect(within(second).getByLabelText('Read by 0 of 1')).toBeTruthy();
  });
});
