import { afterEach, describe, expect, it } from 'bun:test';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Member } from '../../../api/clients/chat';
import { listMembers } from '../../../api/clients/chat';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { chatKeys } from '../../../api/queries/chatKeys';
import type { WsState, WsTransport } from '../../../api/ws';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { ConversationHeader } from '../ConversationHeader';
import { GroupInfoPanel } from '../GroupInfoPanel';
import { parseChatWsFrame } from '../state/wsFrame';
import { createChatSync } from '../state/chatSync';
import { AccessProvider } from '../../../api/AccessProvider';
import { useMentionCandidates } from '../state/useBuzz';
import { useMembers } from '../state/useChat';

const EPOCH = 0;
const GROUP_ID = 'c1';
const GROUP_NAME = 'Product Team';

const OWNER = { userId: 'u-owner', displayName: 'Alex Morgan' };
const ADMIN = { userId: 'u-admin', displayName: 'Casey Admin' };
const MEMBER = { userId: 'u-member', displayName: 'Jordan Lee' };
const GUEST = { userId: 'u-guest', displayName: 'Pat Guest' };
const EXTERNAL = { userId: 'u-ext', displayName: 'Sam External' };
const DEACTIVATED = { userId: 'u-gone', displayName: 'Riley Gone' };

function person(
  who: { userId: string; displayName: string },
  over: Partial<Member> = {}
): Member {
  return {
    ...who,
    isGuest: false,
    isExternal: false,
    isActive: true,
    lastReadSeq: 0,
    role: 'member',
    ...over,
  };
}

function roster(): Member[] {
  return [
    person(OWNER, { role: 'owner' }),
    person(ADMIN, { role: 'admin' }),
    person(MEMBER),
    person(GUEST, { isGuest: true }),
    person(EXTERNAL, { isExternal: true }),
    person(DEACTIVATED, { isActive: false }),
  ];
}

function makeConv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-04T09:00:00.000Z';
  return {
    id: GROUP_ID,
    kind: 'channel',
    name: GROUP_NAME,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 6,
    lastSeq: 0,
    lastReadSeq: 0,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

/** A transport that answers the member list from `state.members` and records every request. */
function makeRuntime(state: { members: Member[] }, extra?: (req: TransportRequest) => unknown): {
  runtime: RuntimeHandle;
  requests: Recorded[];
} {
  const requests: Recorded[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push({ method: req.method, path: req.path, body: req.body ?? null });
      if (req.method === 'GET' && req.path.startsWith(`/v1/conversations/${GROUP_ID}/members`)) {
        return { data: state.members, nextCursor: null } as T;
      }
      return (extra?.(req) ?? undefined) as T;
    },
  };
  return {
    requests,
    runtime: {
      router: {
        auth: transport,
        forFeature: () => transport,
        external: () => async () => new Response(null, { status: 200 }),
      },
      setActingUser() {},
      resetDemo() {},
    },
  };
}

function wrap(runtime: RuntimeHandle, qc: QueryClient, ui: ReactNode) {
  return (
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <TooltipProvider>{ui}</TooltipProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
}

const USERS_BY_ID = new Map<string, UserProfile>();

function newClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderPanel(callerId: string, members: Member[], runtime: RuntimeHandle) {
  return render(
    wrap(
      runtime,
      newClient(),
      <GroupInfoPanel
        conversation={makeConv()}
        members={members}
        usersById={USERS_BY_ID}
        currentUserId={callerId}
        isGuest={false}
        onAddMembers={() => {}}
        onClose={() => {}}
      />
    )
  );
}

/** The item labels a member's "..." menu offers, or null when the row has no menu. */
async function menuItemsFor(user: ReturnType<typeof userEvent.setup>, name: string): Promise<string[] | null> {
  const trigger = screen.queryByRole('button', { name: `Options for ${name}` });
  if (!trigger) return null;
  await user.click(trigger);
  const items = await screen.findAllByRole('menuitem');
  const labels = items.map((item) => item.textContent ?? '');
  await user.keyboard('{Escape}');
  await waitFor(() => expectAbsent(screen.queryByRole('menu')));
  return labels;
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((r) => setTimeout(r, 20));
});

describe('Group info member menu', () => {
  it('offers each caller only the actions the rules allow (owner, admin, member, guest)', async () => {
    const user = userEvent.setup();
    const state = { members: roster() };

    // Owner: every eligible row gets the full menu; guests, external and deactivated members get removal only.
    const owner = makeRuntime(state);
    const ownerView = renderPanel(OWNER.userId, state.members, owner.runtime);
    expect(await menuItemsFor(user, OWNER.displayName)).toBeNull();
    expect(await menuItemsFor(user, MEMBER.displayName)).toEqual([
      'Make admin',
      'Transfer ownership',
      'Remove from group',
    ]);
    expect(await menuItemsFor(user, ADMIN.displayName)).toEqual([
      'Remove admin',
      'Transfer ownership',
      'Remove from group',
    ]);
    expect(await menuItemsFor(user, GUEST.displayName)).toEqual(['Remove from group']);
    expect(await menuItemsFor(user, EXTERNAL.displayName)).toEqual(['Remove from group']);
    expect(await menuItemsFor(user, DEACTIVATED.displayName)).toEqual(['Remove from group']);
    ownerView.unmount();

    // Admin: plain members and guests only.
    const admin = makeRuntime(state);
    const adminView = renderPanel(ADMIN.userId, state.members, admin.runtime);
    expect(await menuItemsFor(user, ADMIN.displayName)).toBeNull();
    expect(await menuItemsFor(user, OWNER.displayName)).toBeNull();
    expect(await menuItemsFor(user, MEMBER.displayName)).toEqual(['Remove from group']);
    expect(await menuItemsFor(user, GUEST.displayName)).toEqual(['Remove from group']);
    adminView.unmount();

    // Member and guest: no menu on any row.
    for (const caller of [MEMBER.userId, GUEST.userId]) {
      const view = renderPanel(caller, state.members, makeRuntime(state).runtime);
      for (const who of [OWNER, ADMIN, MEMBER, GUEST, EXTERNAL]) {
        expectAbsent(screen.queryByRole('button', { name: `Options for ${who.displayName}` }));
      }
      view.unmount();
    }
  });

  it('shows the Owner, Admin, Guest, External and Deactivated badges and sorts the owner first', async () => {
    const state = { members: roster() };
    const view = renderPanel(MEMBER.userId, state.members, makeRuntime(state).runtime);
    const names = within(screen.getByRole('list', { name: 'Members' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent ?? '');
    expect(names[0]).toContain('Alex Morgan');
    expect(names[1]).toContain('Casey Admin');
    expect(names[0]).toContain('Owner');
    expect(names[1]).toContain('Admin');
    expect(names[2]).toContain('Jordan Lee');
    expect(names[2]).toContain('(you)');
    expect(names[2]).not.toContain('Admin');
    expect(names.find((n) => n.includes('Pat Guest'))).toContain('Guest');
    expect(names.find((n) => n.includes('Sam External'))).toContain('External');
    expect(names.find((n) => n.includes('Riley Gone'))).toContain('Deactivated');
    view.unmount();
  });
});

describe('Group info actions', () => {
  it('makes a member admin at once and sends the PATCH', async () => {
    const user = userEvent.setup();
    const state = { members: roster() };
    const { runtime, requests } = makeRuntime(state, (req) => {
      if (req.method === 'PATCH') return { ...person(MEMBER, { role: 'admin' }) };
      return undefined;
    });
    renderPanel(OWNER.userId, state.members, runtime);

    await user.click(screen.getByRole('button', { name: `Options for ${MEMBER.displayName}` }));
    await user.click(await screen.findByRole('menuitem', { name: 'Make admin' }));

    await waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.method === 'PATCH' &&
            r.path === `/v1/conversations/${GROUP_ID}/members/${MEMBER.userId}` &&
            JSON.stringify(r.body) === JSON.stringify({ role: 'admin' })
        )
      ).toBe(true)
    );
    expectAbsent(screen.queryByRole('dialog'));
  });

  it('confirms removal with a dialog that names the person, then sends the DELETE', async () => {
    const user = userEvent.setup();
    const state = { members: roster() };
    const { runtime, requests } = makeRuntime(state);
    renderPanel(OWNER.userId, state.members, runtime);

    await user.click(screen.getByRole('button', { name: `Options for ${MEMBER.displayName}` }));
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from group' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(`Remove ${MEMBER.displayName} from ${GROUP_NAME}?`)).toBeTruthy();
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false);

    await user.click(within(dialog).getByRole('button', { name: 'Remove from group' }));
    await waitFor(() =>
      expect(
        requests.some((r) => r.method === 'DELETE' && r.path === `/v1/conversations/${GROUP_ID}/members/${MEMBER.userId}`)
      ).toBe(true)
    );
  });

  it('confirms transfer with a dialog, then posts transfer-ownership', async () => {
    const user = userEvent.setup();
    const state = { members: roster() };
    const { runtime, requests } = makeRuntime(state);
    renderPanel(OWNER.userId, state.members, runtime);

    await user.click(screen.getByRole('button', { name: `Options for ${ADMIN.displayName}` }));
    await user.click(await screen.findByRole('menuitem', { name: 'Transfer ownership' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(`Make ${ADMIN.displayName} the owner?`)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Transfer ownership' }));

    await waitFor(() =>
      expect(
        requests.some(
          (r) =>
            r.method === 'POST' &&
            r.path === `/v1/conversations/${GROUP_ID}/transfer-ownership` &&
            JSON.stringify(r.body) === JSON.stringify({ userId: ADMIN.userId })
        )
      ).toBe(true)
    );
  });
});

describe('Owner leave with a handover', () => {
  function renderHeader(
    members: Member[],
    onLeave: (transferTo?: string) => Promise<void> | void,
    callerId = OWNER.userId
  ) {
    return render(
      <TooltipProvider>
        <ConversationHeader
          conversation={makeConv()}
          usersById={USERS_BY_ID}
          onBack={() => {}}
          onOpenGroupInfo={() => {}}
          members={members}
          currentUserId={callerId}
          onLeave={onLeave}
        />
      </TooltipProvider>
    );
  }

  it('keeps Leave group disabled until the roster has loaded', async () => {
    const user = userEvent.setup();
    const calls: Array<string | undefined> = [];
    render(
      <TooltipProvider>
        <ConversationHeader
          conversation={makeConv()}
          usersById={USERS_BY_ID}
          onBack={() => {}}
          onOpenGroupInfo={() => {}}
          members={[]}
          membersLoaded={false}
          currentUserId={OWNER.userId}
          onLeave={(transferTo) => {
            calls.push(transferTo);
          }}
        />
      </TooltipProvider>
    );

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    const item = (await screen.findByText('Leave group')).closest('[role="menuitem"]');
    expect(item?.getAttribute('aria-disabled')).toBe('true');
    await user.click(await screen.findByText('Leave group'));
    expectAbsent(screen.queryByRole('dialog'));
    expect(calls).toEqual([]);
  });

  it('lists only eligible successors, waits for a pick, and keeps the dialog open when the handover is refused', async () => {
    const user = userEvent.setup();
    const calls: Array<string | undefined> = [];
    let refuseOnce = true;
    renderHeader(roster(), async (transferTo) => {
      calls.push(transferTo);
      if (refuseOnce) {
        refuseOnce = false;
        throw new ApiError({
          status: 409,
          code: 'owner_transfer_required',
          message: 'Hand ownership to another member before you leave.',
        });
      }
    });

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByText('Leave group'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Hand over ownership first')).toBeTruthy();
    const radios = within(dialog).getAllByRole('radio');
    expect(radios.map((r) => r.textContent ?? '')).toEqual([
      expect.stringContaining(ADMIN.displayName),
      expect.stringContaining(MEMBER.displayName),
    ]);
    const leave = within(dialog).getByRole('button', { name: 'Leave group' }) as HTMLButtonElement;
    expect(leave.disabled).toBe(true);

    await user.click(within(dialog).getByRole('radio', { name: new RegExp(MEMBER.displayName) }));
    expect(leave.disabled).toBe(false);
    await user.click(leave);

    expect(calls).toEqual([MEMBER.userId]);
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Hand ownership to another member before you leave.');
    expect(screen.getByRole('dialog')).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: 'Leave group' }));
    expect(calls).toEqual([MEMBER.userId, MEMBER.userId]);
  });

  it('uses the plain confirm when the owner is alone or no member is eligible', async () => {
    const user = userEvent.setup();
    const calls: Array<string | undefined> = [];
    const onlyIneligible = roster().filter((m) => m.userId === OWNER.userId || m.isGuest || m.isExternal || !m.isActive);
    const view = renderHeader(onlyIneligible, (transferTo) => {
      calls.push(transferTo);
    });

    await user.click(screen.getByRole('button', { name: 'Conversation options' }));
    await user.click(await screen.findByText('Leave group'));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText('Leave group?')).toBeTruthy();
    await user.click(within(confirm).getByRole('button', { name: 'Leave group' }));
    expect(calls).toEqual([undefined]);
    view.unmount();
  });
});

describe('Group info live updates', () => {
  it('refetches the roster on conversation.member_role_changed and shows the new role', async () => {
    const state = { members: roster() };
    const { runtime } = makeRuntime(state);
    const qc = newClient();

    const ws = fakeWs();
    const transport = runtime.router.forFeature('chat');
    const sync = createChatSync({ transport, ws, queryClient: qc, epoch: EPOCH, selfUserId: OWNER.userId });
    sync.start();

    function LiveRoster() {
      const membersQuery = useQuery<Member[]>(
        {
          queryKey: chatKeys.members(EPOCH, GROUP_ID),
          queryFn: () => listMembers(transport, GROUP_ID),
        },
        qc
      );
      return (
        <GroupInfoPanel
          conversation={makeConv()}
          members={membersQuery.data ?? []}
          usersById={USERS_BY_ID}
          currentUserId={OWNER.userId}
          isGuest={false}
          onAddMembers={() => {}}
          onClose={() => {}}
        />
      );
    }

    render(wrap(runtime, qc, <LiveRoster />));
    await screen.findByRole('list', { name: 'Members' });
    const memberRow = () =>
      within(screen.getByRole('list', { name: 'Members' })).getByText(MEMBER.displayName).closest('li');
    expect(memberRow()?.textContent).not.toContain('Admin');

    // Another client promotes Jordan; the server pushes the event to the open room.
    state.members = state.members.map((m) => (m.userId === MEMBER.userId ? { ...m, role: 'admin' } : m));
    await act(async () => {
      ws.emitFrame({
        type: 'event',
        event: {
          id: 'e-1',
          type: 'conversation.member_role_changed',
          data: { conversationId: GROUP_ID, userId: MEMBER.userId, role: 'admin' },
        },
      });
    });

    await waitFor(() => expect(memberRow()?.textContent).toContain('Admin'));
    sync.stop();
  });

  it('maps role and handover frames to a roster refresh and keeps removal reasons', () => {
    expect(
      parseChatWsFrame({
        type: 'event',
        event: { type: 'conversation.owner_transferred', data: { conversationId: GROUP_ID, fromUserId: 'a', toUserId: 'b', reason: 'left' } },
      })
    ).toEqual({ kind: 'conversation.roles_changed', conversationId: GROUP_ID });
    expect(
      parseChatWsFrame({
        type: 'event',
        event: { type: 'conversation.left', data: { conversationId: GROUP_ID, reason: 'removed' } },
      })
    ).toEqual({ kind: 'conversation.left', conversationId: GROUP_ID, reason: 'removed' });
  });
});

function fakeWs(): WsTransport & { emitFrame(f: unknown): void } {
  let state: WsState = 'idle';
  const frames = new Set<(f: unknown) => void>();
  const resyncs = new Set<() => void>();
  return {
    connect() {
      state = 'open';
    },
    disconnect() {
      state = 'closed';
    },
    send() {},
    onFrame(h) {
      frames.add(h);
      return () => frames.delete(h);
    },
    onResync(h) {
      resyncs.add(h);
      return () => resyncs.delete(h);
    },
    state() {
      return state;
    },
    emitFrame(f) {
      for (const h of [...frames]) h(f);
    },
  };
}

describe('Member list query ownership', () => {
  it('shows no presence dots when the org has presence switched off', async () => {
    const { runtime } = makeRuntime({ members: roster() });
    const dots = (root: HTMLElement) => root.querySelectorAll('[aria-label="Members"] span.ring-background').length;
    const on = renderPanel(OWNER.userId, roster(), runtime);
    expect(dots(on.container)).toBeGreaterThan(0);
    on.unmount();

    const off = render(
      wrap(
        runtime,
        newClient(),
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <GroupInfoPanel
            conversation={makeConv()}
            members={roster()}
            usersById={USERS_BY_ID}
            currentUserId={OWNER.userId}
            isGuest={false}
            onAddMembers={() => {}}
            onClose={() => {}}
          />
        </AccessProvider>
      )
    );
    expect(off.container.querySelector('[aria-label="Members"]')).not.toBeNull();
    expect(dots(off.container)).toBe(0);
  });

  it('refetches the real roster after a role change while the mention picker also reads it', async () => {
    const state = { members: roster() };
    const { runtime, requests } = makeRuntime(state);
    const qc = newClient();
    function Probe() {
      const members = useMembers(GROUP_ID);
      // Mounted last so its options are the newest on the shared key, as in ChatModule.
      useMentionCandidates(GROUP_ID);
      return <span data-testid="count">{members.data?.length ?? 'none'}</span>;
    }
    render(
      wrap(
        runtime,
        qc,
        <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
          <Probe />
        </AccessProvider>
      )
    );
    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('6'));
    const gets = () => requests.filter((r) => r.method === 'GET' && r.path.includes('/members')).length;
    const before = gets();

    await act(async () => {
      await qc.invalidateQueries({ queryKey: chatKeys.members(EPOCH, GROUP_ID) });
    });

    await waitFor(() => expect(gets()).toBe(before + 1));
    expect(screen.getByTestId('count').textContent).toBe('6');
  });
});
