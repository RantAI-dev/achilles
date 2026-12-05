// W2-22: the open chat room lives in the path (/chat/<id>). Cold load, popstate, push and replace.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { AccessProvider } from '../../../api/AccessProvider';
import type { Conversation } from '../../../api/clients/chat';
import type { Transport, TransportRequest } from '../../../api/http';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { AchillesShell } from '../../../components/layout/AchillesShell';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { chatNav, hasChatNavigated } from '../state/chatNav';
import { closeChatRoom } from '../state/chatRouteHistory';

const ROOM_A = 'room-a-0001';
const ROOM_B = 'room-b-0002';
const UNAVAILABLE = "This conversation isn't available.";

function conv(id: string, name: string): Conversation {
  const at = '2026-12-01T09:00:00.000Z';
  return {
    id, kind: 'channel', name, description: '', peer: null, hasExternalGuests: false,
    memberCount: 2, lastSeq: 0, lastReadSeq: 0, unreadCount: 0, lastMessageAt: at, lastMessage: null,
    createdAt: at, updatedAt: at, archivedAt: null, archivedBy: null,
  };
}

const LIST = [conv(ROOM_A, 'Room Alpha'), conv(ROOM_B, 'Room Bravo')];

function makeRuntime(convs: Conversation[]): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const path = req.path.split('?')[0];
      if (path === '/v1/conversations') return { data: convs, nextCursor: null } as T;
      const one = /^\/v1\/conversations\/([^/]+)$/.exec(path);
      if (one) {
        const found = convs.find((c) => c.id === one[1]);
        if (found) return found as T;
        throw Object.assign(new Error('not found'), { status: 404 });
      }
      return { data: [], nextCursor: null } as T;
    },
  };
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(new Blob(['x']), { status: 200 }),
    },
    setActingUser() {},
    resetDemo() {},
  };
}

let openEntity: ((module: string, id: string) => void) | null = null;
function Probe() {
  const { navigateToEntity } = useAchilles();
  openEntity = navigateToEntity;
  return null;
}

/** Mounts the whole shell at `path`, with the conversations list served from `convs`. */
async function mountApp(path: string, convs: Conversation[] = LIST) {
  window.history.replaceState(null, '', path);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RuntimeProvider runtime={makeRuntime(convs)}>
          <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['chat']} migrated={['chat']}>
            <AchillesProvider dataSource={seedWorkspaceDataSource}>
              <Probe />
              <AchillesShell />
            </AchillesProvider>
          </AccessProvider>
        </RuntimeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  // The list is the membership truth; wait for it before any room can resolve.
  await screen.findAllByText('Room Alpha');
}

function pathname(): string {
  return window.location.pathname;
}

afterEach(async () => {
  // sonner keeps toasts in a module store, so one test's message would show in the next.
  toast.dismiss();
  cleanup();
  resetAllStores();
  openEntity = null;
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('chat room in the URL (W2-22)', () => {
  it('loads /chat/<id> and opens that room, keeping the URL', async () => {
    await mountApp(`/chat/${ROOM_A}`);
    await waitFor(() => expect(chatNav.getSnapshot().activeConversationId).toBe(ROOM_A));
    expect(pathname()).toBe(`/chat/${ROOM_A}`);
  });

  it('ends at /chat with the toast for an id that is not in the list', async () => {
    await mountApp('/chat/bogus');
    await screen.findByText(UNAVAILABLE);
    expect(pathname()).toBe('/chat');
    expect(chatNav.getSnapshot().activeConversationId).toBeNull();
  });

  it('gives the same toast and the list for an id that exists but is not visible', async () => {
    // The list does not contain the room, so the cold load cannot tell "not found" from "not a member".
    await mountApp(`/chat/${ROOM_B}`, [conv(ROOM_A, 'Room Alpha')]);
    await screen.findByText(UNAVAILABLE);
    expect(pathname()).toBe('/chat');
  });

  it('a cold load keeps the URL while the list is still loading', async () => {
    await mountApp(`/chat/${ROOM_A}`);
    expect(pathname()).toBe(`/chat/${ROOM_A}`);
    expect(hasChatNavigated()).toBe(true);
  });

  it('room A, room B, back opens room A again, one history entry per room', async () => {
    await mountApp('/chat');
    await screen.findAllByText('Room Bravo');
    const before = window.history.length;
    act(() => chatNav.setActiveConversationId(ROOM_A));
    act(() => chatNav.setActiveConversationId(ROOM_B));
    expect(window.history.length).toBe(before + 2);
    expect(pathname()).toBe(`/chat/${ROOM_B}`);

    act(() => window.history.back());
    await waitFor(() => expect(chatNav.getSnapshot().activeConversationId).toBe(ROOM_A));
    expect(pathname()).toBe(`/chat/${ROOM_A}`);
    expect(window.history.length).toBe(before + 2);
  });

  it('one user click is one push', async () => {
    await mountApp('/chat');
    await screen.findAllByText('Room Bravo');
    const before = window.history.length;
    act(() => chatNav.setActiveConversationId(ROOM_A));
    expect(window.history.length).toBe(before + 1);
    expect(pathname()).toBe(`/chat/${ROOM_A}`);
  });

  it('dissolving the open room ends at /chat with no new history entry', async () => {
    await mountApp(`/chat/${ROOM_A}`);
    await waitFor(() => expect(chatNav.getSnapshot().activeConversationId).toBe(ROOM_A));
    const before = window.history.length;
    // A system exit (chatEvents evicts the room) clears chatNav without a user action.
    act(() => chatNav.setActiveConversationId(null));
    expect(pathname()).toBe('/chat');
    expect(window.history.length).toBe(before);
  });

  it('a notification click pushes /chat/<id> once', async () => {
    await mountApp('/chat');
    await screen.findAllByText('Room Bravo');
    const before = window.history.length;
    act(() => openEntity?.('chat', ROOM_B));
    await waitFor(() => expect(pathname()).toBe(`/chat/${ROOM_B}`));
    expect(window.history.length).toBe(before + 1);
    expect(chatNav.getSnapshot().activeConversationId).toBe(ROOM_B);
  });

  it('a chat resync right after a cold load still sees the open room', async () => {
    await mountApp(`/chat/${ROOM_B}`);
    await waitFor(() => expect(chatNav.getSnapshot().activeConversationId).toBe(ROOM_B));
    // chatSync restores the open room only after navigation has started, which a validated cold load does.
    expect(hasChatNavigated()).toBe(true);
  });

  it('the close button goes back to the list it was opened from, adding no entry', async () => {
    await mountApp('/chat');
    await screen.findAllByText('Room Bravo');
    act(() => chatNav.setActiveConversationId(ROOM_A));
    expect(pathname()).toBe(`/chat/${ROOM_A}`);
    const before = window.history.length;
    act(() => closeChatRoom());
    await waitFor(() => expect(chatNav.getSnapshot().activeConversationId).toBeNull());
    expect(pathname()).toBe('/chat');
    expect(window.history.length).toBe(before);
  });

  it('the close button replaces a room entry that was not opened from the list', async () => {
    await mountApp(`/chat/${ROOM_A}`);
    await waitFor(() => expect(chatNav.getSnapshot().activeConversationId).toBe(ROOM_A));
    const before = window.history.length;
    act(() => closeChatRoom());
    expect(pathname()).toBe('/chat');
    expect(chatNav.getSnapshot().activeConversationId).toBeNull();
    expect(window.history.length).toBe(before);
  });
});
