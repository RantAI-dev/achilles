import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Member, Message } from '../../../api/clients/chat';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import usersFixture from '../../../demo/fixtures/users.json';
import type { UserProfile } from '../../../types/achilles';
import { MessageList } from '../MessageList';
import { ThreadPanel } from '../ThreadPanel';
import type { ChatMessage } from '../mentionBuzzTypes';
import type { MessageLog, PendingMessage } from '../state/messageLog';

// W2-21 item 2: the timeline lands at the newest message and follows it like a messenger.
// happy-dom has no layout, so the scroller's metrics are stubbed: each message is ROW px tall and
// the view is VIEW px tall. The stub clamps scrollTop the way a browser does.

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const AT = '2026-12-04T09:00:00.000Z';
const ROW = 100;
const VIEW = 400;
/** Messages in the loaded timeline; kept small so each render stays cheap under a loaded test run. */
const N = 12;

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

// A fake ResizeObserver: a test fires the callbacks itself, as a browser would after a size change.
interface FakeObserver {
  callback: ResizeObserverCallback;
}
const observers: FakeObserver[] = [];
const RealResizeObserver = globalThis.ResizeObserver;

class FakeResizeObserver {
  private readonly entry: FakeObserver;
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback };
    observers.push(this.entry);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    const at = observers.indexOf(this.entry);
    if (at >= 0) observers.splice(at, 1);
  }
}

function fireResize(): void {
  for (const o of [...observers]) o.callback([], {} as ResizeObserver);
}

beforeEach(() => {
  contentHeight = 0;
  scrollTopValue = 0;
  observers.length = 0;
  installLayout();
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  restoreLayout();
  globalThis.ResizeObserver = RealResizeObserver;
});

function makeMsg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: `m${seq}`,
    conversationId: 'c-1',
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

function seq(from: number, to: number, over: Partial<Message> = {}): Message[] {
  const out: Message[] = [];
  for (let n = from; n <= to; n += 1) out.push(makeMsg(n, over));
  return out;
}

function makePending(key: string): PendingMessage {
  return { key, body: 'my reply', attachmentIds: [], status: 'sending', retryable: false };
}

function profile(id: string, name: string): UserProfile {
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

const members: Member[] = [
  { userId: ALEX_ID, displayName: 'Alex Morgan', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 0 },
  { userId: JORDAN_ID, displayName: 'Jordan Lee', isGuest: false, isExternal: false, isActive: true, lastReadSeq: 0 },
];
const usersById = new Map<string, UserProfile>([
  [ALEX_ID, profile(ALEX_ID, 'Alex Morgan')],
  [JORDAN_ID, profile(JORDAN_ID, 'Jordan Lee')],
]);

const runtime = {
  router: {
    auth: { request: async () => ({}) },
    forFeature: () => ({ request: async () => ({}) }),
    external: () => async () => new Response(null, { status: 200 }),
  },
  ws: {
    connect() {},
    disconnect() {},
    send() {},
    onFrame: () => () => {},
    onResync: () => () => {},
    state: () => 'idle',
  },
  setActingUser() {},
  resetDemo() {},
} as unknown as RuntimeHandle;

function logOf(messages: Message[], pending: PendingMessage[] = []): MessageLog {
  return {
    messages,
    loadedSeq: messages.length ? messages[messages.length - 1].seq : 0,
    olderCursor: null,
    hasOlder: false,
    pending,
    loaded: true,
  };
}

interface TimelineProps {
  messages: Message[];
  pending?: PendingMessage[];
  highlightedMessageId?: string | null;
  conversationId?: string;
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function timelineUi({ messages, pending = [], highlightedMessageId = null, conversationId = 'c-1' }: TimelineProps) {
  contentHeight = (messages.length + pending.length) * ROW;
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <MessageList
              conversationId={conversationId}
              conversationKind="channel"
              log={logOf(messages, pending)}
              isLoading={false}
              isError={false}
              members={members}
              usersById={usersById}
              currentUser={profile(ALEX_ID, 'Alex Morgan')}
              loadingOlder={false}
              onLoadOlder={() => {}}
              onRetry={() => {}}
              highlightedMessageId={highlightedMessageId}
            />
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function threadUi(replies: Message[], root: Message) {
  contentHeight = replies.length * ROW;
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <ThreadPanel
              conversationId="c-1"
              conversationKind="channel"
              root={root as unknown as ChatMessage}
              replies={replies as unknown as ChatMessage[]}
              loading={false}
              hasOlder={false}
              onLoadOlder={() => {}}
              onClose={() => {}}
              members={members}
              usersById={usersById}
              currentUser={profile(ALEX_ID, 'Alex Morgan')}
              isGuest={false}
            />
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function scroller(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('.overflow-y-auto');
  if (!el) throw new Error('timeline scroller not rendered');
  return el;
}

/** The user scrolls to `top`; the scroll event tells the timeline where the view is. */
function userScrollsTo(el: HTMLElement, top: number): void {
  el.scrollTop = top;
  fireEvent.scroll(el);
}

const BOTTOM = N * ROW - VIEW;

describe('W2-21 item 2: the timeline follows the newest message', () => {
  it('opening a conversation lands at the newest message', () => {
    const { container } = render(timelineUi({ messages: seq(1, N) }));
    expect(scroller(container).scrollTop).toBe(BOTTOM);
  });

  it('sending my own message scrolls to the bottom even from the middle of the history', () => {
    const messages = seq(1, N);
    const { container, rerender } = render(timelineUi({ messages }));
    userScrollsTo(scroller(container), 300);

    rerender(timelineUi({ messages, pending: [makePending('k1')] }));

    expect(scroller(container).scrollTop).toBe((N + 1) * ROW - VIEW);
  });

  it('a message arriving while the view is at the bottom keeps it pinned to the bottom', () => {
    const { container, rerender } = render(timelineUi({ messages: seq(1, N) }));
    expect(scroller(container).scrollTop).toBe(BOTTOM);

    rerender(timelineUi({ messages: [...seq(1, N), makeMsg(N + 1)] }));

    expect(scroller(container).scrollTop).toBe((N + 1) * ROW - VIEW);
  });

  it('a message arriving while the view is away from the bottom leaves it alone and offers Jump to latest', () => {
    const messages = seq(1, N);
    const { container, rerender } = render(timelineUi({ messages }));
    userScrollsTo(scroller(container), 300);

    rerender(timelineUi({ messages: [...messages, makeMsg(N + 1)] }));

    expect(scroller(container).scrollTop).toBe(300);
    const jump = screen.getByRole('button', { name: 'Jump to latest' });
    console.log('STEP-found-button');

    fireEvent.click(jump);

    expect(scroller(container).scrollTop).toBe((N + 1) * ROW - VIEW);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
  });

  it('older messages prepended at the top keep the visible message in place', () => {
    const messages = seq(1, N);
    const { container, rerender } = render(timelineUi({ messages }));
    userScrollsTo(scroller(container), 300);

    // Ten older messages arrive above; the content grows by 1000px.
    rerender(timelineUi({ messages: [...seq(-9, 0), ...messages] }));

    // newScrollTop = newScrollHeight - oldScrollHeight + oldScrollTop
    expect(scroller(container).scrollTop).toBe((N + 10) * ROW - N * ROW + 300);
  });

  it('the view stays at the bottom when the content grows without a new message', () => {
    const { container } = render(timelineUi({ messages: seq(1, N) }));
    expect(scroller(container).scrollTop).toBe(BOTTOM);

    // A late image or font makes the messages taller; no message arrives.
    contentHeight = N * ROW + 300;
    act(() => fireResize());

    expect(scroller(container).scrollTop).toBe(contentHeight - VIEW);
  });

  it('a reply I send in the thread scrolls the thread to its newest reply even when I had scrolled up', () => {
    const root = makeMsg(0, { id: 'root', threadRootId: null });
    const replies = seq(1, N).map((m) => ({ ...m, threadRootId: 'root' }));
    const { container, rerender } = render(threadUi(replies, root));
    expect(scroller(container).scrollTop).toBe(BOTTOM);
    userScrollsTo(scroller(container), 300);

    const mine = { ...makeMsg(N + 1, { senderId: ALEX_ID }), threadRootId: 'root' };
    rerender(threadUi([...replies, mine], root));

    expect(scroller(container).scrollTop).toBe((N + 1) * ROW - VIEW);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
  });

  it('the view does not move when the content grows and the person had scrolled up', () => {
    const { container } = render(timelineUi({ messages: seq(1, N) }));
    userScrollsTo(scroller(container), 300);

    contentHeight = N * ROW + 300;
    act(() => fireResize());

    expect(scroller(container).scrollTop).toBe(300);
  });

  it('switching conversations lands at the bottom even while a quote highlight from the old one is active', () => {
    const { container, rerender } = render(timelineUi({ messages: seq(1, N), highlightedMessageId: 'm5' }));
    // The other conversation's messages have their own ids, so the stale m5 is not in its timeline.
    const other = seq(1, N).map((m) => ({ ...m, id: `b${m.seq}`, conversationId: 'c-2' }));
    rerender(timelineUi({ messages: other, highlightedMessageId: 'm5', conversationId: 'c-2' }));
    expect(scroller(container).scrollTop).toBe(BOTTOM);
  });

  it('older messages prepended in the same commit as a new arrival still keep the visible message in place', () => {
    const messages = seq(1, N);
    const { container, rerender } = render(timelineUi({ messages }));
    userScrollsTo(scroller(container), 300);

    rerender(timelineUi({ messages: [...seq(-9, 0), ...messages, makeMsg(N + 1)] }));

    // 23 messages (2300px) against 12 (1200px) before: newScrollTop = 2300 - 1200 + 300.
    expect(scroller(container).scrollTop).toBe(1400);
    expect(screen.getByRole('button', { name: 'Jump to latest' })).toBeTruthy();
  });

  it('a quote jump highlight is not pulled back to the bottom when the view opens', () => {
    const { container } = render(timelineUi({ messages: seq(1, N), highlightedMessageId: 'm5' }));
    expect(scroller(container).scrollTop).not.toBe(BOTTOM);
  });
});

describe('W2-24: Jump to latest sits outside the messages', () => {
  it('the button is not inside the scroll container, the view does not move when it appears, and clicking lands at the newest message', () => {
    const messages = seq(1, N);
    const { container, rerender } = render(timelineUi({ messages }));

    userScrollsTo(scroller(container), 300);
    rerender(timelineUi({ messages: [...messages, makeMsg(N + 1)] }));

    const jump = screen.getByRole('button', { name: 'Jump to latest' });
    // It lives in its own row under the list, so it can never cover a message row.
    // bun's toBeNull passes on non-null happy-dom nodes, so compare booleans.
    expect(jump.closest('.overflow-y-auto') === null).toBe(true);
    expect(jump.closest('.absolute') === null).toBe(true);
    // Its appearance does not move the view.
    expect(scroller(container).scrollTop).toBe(300);

    fireEvent.click(jump);
    expect(scroller(container).scrollTop).toBe((N + 1) * ROW - VIEW);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).toBeNull();
  });
});
