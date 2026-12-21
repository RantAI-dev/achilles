import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { resetAllStores } from '../../../store/resetRegistry';
import type { UserProfile } from '../../../types/achilles';
import { RoomArchivedProvider } from '../ArchivedRoom';
import { DetailsPins } from '../DetailsPins';
import { RoomDock } from '../RoomDock';
import { RoomSidePanel } from '../RoomSidePanel';
import { chatNav, getChatNavSnapshot, setGroupInfoOpen, useChatNav } from '../state/chatNav';
import { PHONE_QUERY } from '../../../lib/phone';

const AT = '2026-12-04T08:30:00.000Z';

function makeMsg(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'c1',
    seq: 1,
    senderId: 'u-alice',
    kind: 'text',
    body: 'Original thought',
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

function makeConv(): Conversation {
  return {
    id: 'c1',
    kind: 'channel',
    name: 'Room 1',
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    lastMessageAt: AT,
    lastMessage: null,
    createdAt: AT,
    updatedAt: AT,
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

let pinsFail = false;
const PIN = (id: string, body: string): Message => ({ ...makeMsg(id), body, pinnedAt: AT, pinnedBy: 'u-alice' });

function makeRuntime(): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (/\/messages\/root1$/.test(req.path)) return makeMsg('root1', { replyCount: 0 }) as T;
      if (req.path.includes('/pins')) {
        if (pinsFail) throw new Error('offline');
        return { data: [PIN('p1', 'First pin')], nextCursor: null } as T;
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
  };
}


afterEach(() => {
  cleanup();
  resetAllStores();
  pinsFail = false;
});

describe('RoomDock focus', () => {
  function Harness({ withOpener }: { withOpener: boolean }) {
    const [open, setOpen] = useState(false);
    const [key, setKey] = useState('details');
    return (
      <div>
        <button type="button" data-room-focus-return>
          Options
        </button>
        {withOpener && (
          <button type="button" onClick={() => setOpen(true)}>
            Open
          </button>
        )}
        <button type="button" onClick={() => setOpen(false)}>
          Close outside
        </button>
        <RoomDock open={open} contentKey={key}>
          {key === 'details' ? (
            <button type="button" onClick={() => setKey('pins')}>
              Manage pinned
            </button>
          ) : (
            <button type="button" onClick={() => setOpen(false)}>
              Close pins
            </button>
          )}
        </RoomDock>
      </div>
    );
  }

  it('moves focus in on open and back to the opener on close', async () => {
    render(<Harness withOpener />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(document.activeElement?.contains(screen.getByRole('button', { name: 'Manage pinned' }))).toBe(true));
    screen.getByRole('button', { name: 'Manage pinned' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Manage pinned' }));
    // The control that switched the content is gone, so focus goes to the column, not to the page.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement?.contains(screen.getByRole('button', { name: 'Close pins' }))).toBe(true);
    screen.getByRole('button', { name: 'Close pins' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Close pins' }));
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('falls back to the header control when the opener is gone', async () => {
    const { rerender } = render(<Harness withOpener />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Manage pinned' })).toBeTruthy());
    // A menu item opened the column and was removed with its menu.
    rerender(<Harness withOpener={false} />);
    screen.getByRole('button', { name: 'Manage pinned' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Manage pinned' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close pins' })).toBeTruthy());
    screen.getByRole('button', { name: 'Close pins' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Close pins' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Options' })));
  });
});

describe('DetailsPins', () => {
  it('shows a failed load with a retry instead of an empty section', () => {
    let retries = 0;
    render(<DetailsPins pins={[]} nameOf={() => 'Alice'} timeZone="UTC" canManage failed onRetry={() => (retries += 1)} />);
    expect(screen.getByText(/Couldn't load the pinned messages/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retries).toBe(1);
  });

  it('offers Manage pinned only to someone who can change the pins', () => {
    const pins = [PIN('p1', 'One')];
    const { rerender } = render(<DetailsPins pins={pins} nameOf={() => 'Alice'} timeZone="UTC" canManage onShowAll={() => {}} />);
    expect(screen.getByRole('button', { name: 'Manage pinned' })).toBeTruthy();
    rerender(<DetailsPins pins={pins} nameOf={() => 'Alice'} timeZone="UTC" canManage={false} onShowAll={() => {}} />);
    expectAbsent(screen.queryByRole('button', { name: 'Manage pinned' }));
  });
});

describe('RoomSidePanel details and pins', () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const runtime = makeRuntime();
  const conv = makeConv();
  const self = makeProfile('u-self', 'Self User');
  const users = new Map<string, UserProfile>([['u-alice', makeProfile('u-alice', 'Alice Chen')]]);

  function Panel({ jumps }: { jumps: string[] }) {
    const nav = useChatNav();
    return (
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <TooltipProvider>
              <RoomArchivedProvider archived={false}>
                <RoomSidePanel
                  conversation={conv}
                  openThreadRootId={nav.openThreadRootId}
                  pinsOpen={nav.pinsOpen}
                  groupInfoOpen={nav.groupInfoOpen}
                  onAddMembers={() => {}}
                  members={[]}
                  usersById={users}
                  currentUser={self}
                  isGuest={false}
                  timeZone="UTC"
                  onJump={(id) => jumps.push(id)}
                  onToggleReaction={() => {}}
                  onTogglePin={() => {}}
                />
              </RoomArchivedProvider>
            </TooltipProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }

  const withWidth = async (wide: boolean, run: () => Promise<void>) => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes('min-width') ? wide : false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      await run();
    } finally {
      window.matchMedia = real;
    }
  };

  it('goes from Details to the pinned list and back', async () => {
    queryClient.clear();
    await withWidth(true, async () => {
      render(<Panel jumps={[]} />);
      act(() => setGroupInfoOpen(true));
      fireEvent.click(await screen.findByRole('button', { name: 'Manage pinned' }));
      await waitFor(() => expect(getChatNavSnapshot().pinsOpen).toBe(true));
      fireEvent.click(await screen.findByRole('button', { name: /Back to details/i }));
      await waitFor(() => expect(getChatNavSnapshot().groupInfoOpen).toBe(true));
    });
  });

  it('closes Details over the room after a pin is tapped on a phone, and keeps it beside the room on a desktop', async () => {
    for (const wide of [false, true]) {
      cleanup();
      queryClient.clear();
      await withWidth(wide, async () => {
        const jumps: string[] = [];
        render(<Panel jumps={jumps} />);
        act(() => setGroupInfoOpen(true));
        fireEvent.click(await screen.findByText('First pin'));
        expect(jumps).toEqual(['p1']);
        expect(getChatNavSnapshot().groupInfoOpen).toBe(wide);
      });
    }
  });

  it('shows a retry when the pins fail to load', async () => {
    queryClient.clear();
    pinsFail = true;
    await withWidth(true, async () => {
      render(<Panel jumps={[]} />);
      act(() => setGroupInfoOpen(true));
      expect(await screen.findByText(/Couldn't load the pinned messages/)).toBeTruthy();
      pinsFail = false;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText('First pin')).toBeTruthy();
    });
  });
});

describe('RoomSidePanel thread composer focus', () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const runtime = makeRuntime();
  const conv = makeConv();
  const self = makeProfile('u-self', 'Self User');
  const users = new Map<string, UserProfile>([['u-alice', makeProfile('u-alice', 'Alice Chen')]]);

  function Panel({ archived }: { archived: boolean }) {
    const nav = useChatNav();
    return (
      <QueryClientProvider client={queryClient}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <TooltipProvider>
              <RoomArchivedProvider archived={archived}>
                <RoomSidePanel
                  conversation={conv}
                  openThreadRootId={nav.openThreadRootId}
                  pinsOpen={nav.pinsOpen}
                  groupInfoOpen={nav.groupInfoOpen}
                  onAddMembers={() => {}}
                  members={[]}
                  usersById={users}
                  currentUser={self}
                  isGuest={false}
                  timeZone="UTC"
                  onJump={() => {}}
                  onToggleReaction={() => {}}
                  onTogglePin={() => {}}
                />
              </RoomArchivedProvider>
            </TooltipProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }

  const withPhone = async (phone: boolean, run: () => Promise<void>) => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === PHONE_QUERY ? phone : query.includes('min-width') ? !phone : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    try {
      await run();
    } finally {
      window.matchMedia = real;
      act(() => chatNav.setOpenThread(null));
    }
  };

  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });

  it('puts the cursor in the thread composer on a desktop', async () => {
    queryClient.clear();
    await withPhone(false, async () => {
      render(<Panel archived={false} />);
      act(() => chatNav.setOpenThread('root1'));
      const field = await screen.findByRole('textbox', { name: 'Thread reply input' });
      await waitFor(() => expect(document.activeElement).toBe(field));
    });
  });

  it('leaves the cursor out of the thread composer on a phone, where the keyboard would hide the root', async () => {
    queryClient.clear();
    await withPhone(true, async () => {
      render(<Panel archived={false} />);
      act(() => chatNav.setOpenThread('root1'));
      const field = await screen.findByRole('textbox', { name: 'Thread reply input' });
      await settle();
      expect(document.activeElement === field).toBe(false);
    });
  });

  it('shows no composer to focus in an archived room', async () => {
    queryClient.clear();
    await withPhone(false, async () => {
      render(<Panel archived />);
      act(() => chatNav.setOpenThread('root1'));
      await settle();
      expect(screen.queryByRole('textbox', { name: 'Thread reply input' }) === null).toBe(true);
      expect(document.activeElement instanceof HTMLTextAreaElement).toBe(false);
    });
  });
});
