// W2-21 item 2 through the api door: the room mounts at /chat/<id>, its messages come from the
// transport after the first render, and the timeline lands at the newest message and follows my send.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Conversation, Member, Message } from '../../../api/clients/chat';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { AchillesShell } from '../../../components/layout/AchillesShell';
import usersFixture from '../../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';

const ROOM = 'room-timeline-0001';
const AT = '2026-12-04T09:00:00.000Z';
const ROW = 100;
const VIEW = 400;
/** Messages in the room before the send; kept small so each render stays cheap. */
const N = 12;
/** The shell mounts the whole room, which is slow under a loaded test run; the default 1s is too tight. */
const SLOW = { timeout: 5000 };

const SELF_ID = seedWorkspaceDataSource.loadInitialSnapshot().defaultUserId;
const JORDAN_ID = usersFixture[1].id;

// Layout: happy-dom has no layout, so the scroller's metrics are stubbed as in chatTimelineScroll.
// Every message row is ROW px tall and the view is VIEW px tall; the stub clamps scrollTop like a browser.
let contentHeight = 0;
let scrollTopValue = 0;
const descriptors = new Map<string, PropertyDescriptor | undefined>();

function isScroller(el: unknown): boolean {
  return el instanceof HTMLElement && el.classList.contains('overflow-y-auto');
}

function installLayout(): void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  for (const key of ['scrollHeight', 'clientHeight', 'scrollTop']) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
  }
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? contentHeight : 0;
    },
  });
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? VIEW : 0;
    },
  });
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? scrollTopValue : 0;
    },
    set(this: HTMLElement, value: number) {
      if (!isScroller(this)) return;
      scrollTopValue = Math.max(0, Math.min(Number(value), contentHeight - VIEW));
    },
  });
}

function restoreLayout(): void {
  for (const [key, desc] of descriptors) {
    if (desc) Object.defineProperty(HTMLElement.prototype, key, desc);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
  }
  descriptors.clear();
}

function fakeWs() {
  return {
    connect() {},
    disconnect() {},
    send() {},
    onFrame: () => () => {},
    onResync: () => () => {},
    state: () => 'idle' as const,
  };
}

function conv(): Conversation {
  return {
    id: ROOM, kind: 'channel', name: 'Room Alpha', description: '', peer: null, hasExternalGuests: false,
    memberCount: 2, lastSeq: N, lastReadSeq: N, unreadCount: 0, lastMessageAt: AT, lastMessage: null,
    createdAt: AT, updatedAt: AT, archivedAt: null, archivedBy: null,
  };
}

function makeMsg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `m${seq}`,
    conversationId: ROOM,
    seq,
    senderId: JORDAN_ID,
    kind: 'text',
    body: `message ${seq}`,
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

const MEMBERS: Member[] = [
  { userId: SELF_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 0 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 0 },
];

interface Harness {
  /** Resolves the message list request, so the list shows "Loading messages…" until it is called. */
  releaseMessages: () => void;
  requests: TransportRequest[];
}

/** Serves the room over the api transport. The message list waits on `releaseMessages` before it answers. */
function mountRoom(): Harness {
  const requests: TransportRequest[] = [];
  let release: () => void = () => {};
  const messagesGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let messages: Message[] = Array.from({ length: N }, (_, i) => makeMsg(i + 1));

  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      const path = req.path.split('?')[0];
      if (req.method === 'GET' && path === '/v1/conversations') {
        return { data: [conv()], nextCursor: null } as T;
      }
      if (req.method === 'GET' && path === `/v1/conversations/${ROOM}`) return conv() as T;
      if (req.method === 'GET' && path === `/v1/conversations/${ROOM}/members`) {
        return { data: MEMBERS, nextCursor: null } as T;
      }
      if (req.method === 'GET' && path === `/v1/conversations/${ROOM}/messages`) {
        await messagesGate;
        return { data: messages, nextCursor: null } as T;
      }
      if (req.method === 'POST' && path === `/v1/conversations/${ROOM}/messages`) {
        const body = (req.body ?? {}) as { body?: string };
        const sent = makeMsg(N + 1, { senderId: SELF_ID, body: body.body ?? '' });
        messages = [...messages, sent];
        return sent as T;
      }
      return { data: [], nextCursor: null } as T;
    },
  };
  const runtime: RuntimeHandle = {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(null, { status: 200 }),
    },
    ws: fakeWs(),
    setActingUser() {},
    resetDemo() {},
  } as unknown as RuntimeHandle;

  window.history.replaceState(null, '', `/chat/${ROOM}`);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <AchillesShell />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return { releaseMessages: () => release(), requests };
}

/** The timeline scroller: the nearest overflow container around a rendered message. */
function timelineScroller(): HTMLElement {
  const el = screen.getAllByText(/^message \d+$/)[0].closest<HTMLElement>('.overflow-y-auto');
  if (!el) throw new Error('timeline scroller not found');
  return el;
}

/** The user scrolls to `top`; the scroll event tells the timeline where the view is. */
function userScrollsTo(el: HTMLElement, top: number): void {
  el.scrollTop = top;
  fireEvent.scroll(el);
}

/** Mounts the room, checks the loading frame, then lets the messages arrive and waits for the newest one. */
async function openRoomWithMessages(): Promise<Harness> {
  const harness = mountRoom();
  await screen.findAllByText('Room Alpha', undefined, SLOW);
  expect(await screen.findByText('Loading messages…', undefined, SLOW)).toBeTruthy();

  contentHeight = N * ROW;
  harness.releaseMessages();
  expect(await screen.findByText(`message ${N}`, undefined, SLOW)).toBeTruthy();
  return harness;
}

beforeEach(() => {
  contentHeight = 0;
  scrollTopValue = 0;
  installLayout();
});

afterEach(async () => {
  // sonner keeps toasts in a module store, so one test's message would show in the next.
  toast.dismiss();
  cleanup();
  restoreLayout();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('chat timeline through the api door (W2-21 item 2)', () => {
  it('lands at the newest message once the messages arrive after the first render', async () => {
    await openRoomWithMessages();

    expect(timelineScroller().scrollTop).toBe(N * ROW - VIEW);
  });

  it('scrolls to the newest message after I send from the top of the history', async () => {
    await openRoomWithMessages();
    userScrollsTo(timelineScroller(), 0);
    expect(timelineScroller().scrollTop).toBe(0);

    // The sent message adds one row to the timeline.
    contentHeight = (N + 1) * ROW;
    await userEvent.type(screen.getByRole('textbox', { name: 'Message input' }), 'my reply{enter}');
    expect(await screen.findByText('my reply', undefined, SLOW)).toBeTruthy();

    expect(timelineScroller().scrollTop).toBe((N + 1) * ROW - VIEW);
  });
});
