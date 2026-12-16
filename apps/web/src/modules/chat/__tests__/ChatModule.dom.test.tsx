import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import chatFixture from '../../../demo/fixtures/chat.json';
import externalFixture from '../../../demo/fixtures/external.json';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import { ChatModule } from '../ChatModule';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { ChatSyncProvider } from '../state/useChat';
import { chatNav } from '../state/chatNav';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;
const JORDAN_NAME = usersFixture[1].name;
const SAM_ID = externalFixture.users[0].id;

interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

function mountDemoChat() {
  const demo = createDemoRuntime();
  const calls: RecordedCall[] = [];
  const innerFetch = demo.fetch;
  const spiedFetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input.toString();
      let body: unknown = null;
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      calls.push({ method: (init?.method ?? 'GET').toUpperCase(), path, body });
      return innerFetch(input, init);
    },
    {
      setActingUser: (id: string) => innerFetch.setActingUser(id),
      reset: () => innerFetch.reset(),
    }
  );

  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    { ...demo, fetch: spiedFetch }
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  const view = render(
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

  return { view, calls };
}

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('ChatModule on the demo door', () => {
  it('lists seeded conversations, sends a message once, and hides all gated features (B10)', async () => {
    const user = userEvent.setup();
    mountDemoChat();

    // Seeded channels & external DM for Alex Morgan are listed in the sidebar.
    const alexChannels = chatFixture.conversations.filter(
      (c) => c.kind === 'channel' && c.memberIds.includes(ALEX_ID)
    );
    expect(await screen.findByText(alexChannels[0].name!)).toBeTruthy();
    for (const ch of alexChannels) {
      expect(screen.getAllByText(ch.name!).length).toBeGreaterThanOrEqual(1);
    }
    expect(screen.getByText('Sam Rivera')).toBeTruthy();

    // B10: none of the gated prototype features render.
    expect(screen.queryByLabelText('Quick react')).toBeNull();
    expect(screen.queryByText('Summarize Thread')).toBeNull();
    expect(screen.queryByText('Pinned Tab')).toBeNull();
    expect(screen.queryByText('Turn into Task')).toBeNull();
    expect(screen.queryByText('Synced in Tasks')).toBeNull();
    expect(screen.queryByText('Report Issue')).toBeNull();
    expect(screen.queryByText('Buzz')).toBeNull();
    expect(screen.queryByText('Urgent Buzz ON')).toBeNull();
    expect(screen.queryByText('Attach Workspace Asset')).toBeNull();
    expect(screen.queryByText(/Approval Action Card/)).toBeNull();
    expect(screen.queryByText('AI Agent')).toBeNull();
    expect(screen.queryByText('Active in Channel')).toBeNull();

    // Open a room first (no auto-select in W2-1) then send a message once in the feed.
    await user.click(screen.getByRole('button', { name: new RegExp(alexChannels[0].name!) }));
    const input = await screen.findByLabelText('Message input');
    await user.type(input, 'Hello from chat DOM test');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(screen.getAllByText('Hello from chat DOM test').length).toBe(1);
    });
  }, 15000); // Mount, two dialogs and two waits can pass bun's 5 s on a loaded machine.

  it('locks the room behind Details while Details covers it, and leaves it usable beside it', async () => {
    const user = userEvent.setup();
    const real = window.matchMedia;
    const room = chatFixture.conversations.find((c) => c.kind === 'channel' && c.memberIds.includes(ALEX_ID))!;
    for (const wide of [false, true]) {
      window.matchMedia = ((query: string) => ({
        matches: query.includes('min-width: 1024px') ? wide : false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      })) as unknown as typeof window.matchMedia;
      try {
        mountDemoChat();
        await user.click(await screen.findByRole('button', { name: new RegExp(room.name!) }));
        const input = await screen.findByLabelText('Message input');
        expect(input.closest('[inert]')).toBeNull();
        await act(async () => chatNav.setGroupInfoOpen(true));
        await screen.findByRole('complementary', { name: 'Details' });
        expect(input.closest('[inert]') !== null).toBe(!wide);
      } finally {
        window.matchMedia = real;
        cleanup();
        resetAllStores();
      }
    }
  }, 15000);

  it('opens an ext_dm for an accepted external contact and dm for an org member (B7)', async () => {
    const user = userEvent.setup();
    const { calls } = mountDemoChat();

    await screen.findByLabelText('New Conversation');

    // Open New Direct Message dialog and pick accepted external contact Sam Rivera.
    await user.click(screen.getByLabelText('New Conversation'));
    await user.click(await screen.findByText('New Direct Message'));
    const extDialog = await screen.findByRole('dialog');
    await user.type(
      within(extDialog).getByPlaceholderText('Search colleagues or external contacts...'),
      'Sam Rivera'
    );
    await user.click(within(extDialog).getByRole('button', { name: /Sam Rivera/ }));

    await waitFor(() => {
      const post = calls.find(
        (c) =>
          c.method === 'POST' &&
          c.path === '/v1/conversations' &&
          (c.body as { kind?: string })?.kind === 'ext_dm'
      );
      expect(post?.body).toEqual({ kind: 'ext_dm', userId: SAM_ID });
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Sam Rivera' })).toBeTruthy();

    // Open New Direct Message dialog and pick org member Jordan Lee.
    await user.click(screen.getByLabelText('New Conversation'));
    await user.click(await screen.findByText('New Direct Message'));
    const dmDialog = await screen.findByRole('dialog');
    await user.type(
      within(dmDialog).getByPlaceholderText('Search colleagues or external contacts...'),
      JORDAN_NAME
    );
    await user.click(within(dmDialog).getByRole('button', { name: new RegExp(JORDAN_NAME) }));

    await waitFor(() => {
      const post = calls.find(
        (c) =>
          c.method === 'POST' &&
          c.path === '/v1/conversations' &&
          (c.body as { kind?: string })?.kind === 'dm'
      );
      expect(post?.body).toEqual({ kind: 'dm', userId: JORDAN_ID });
    });
    expect(await screen.findByRole('heading', { level: 1, name: JORDAN_NAME })).toBeTruthy();
  }, 15000); // Two dialogs, two POST waits and a 1 s wait for the fixture; see the test above.

  it('uploads a file attachment via blobs and sends it with attachmentIds', async () => {
    const user = userEvent.setup();
    const { calls } = mountDemoChat();

    await user.click(await screen.findByRole('button', { name: /Product Team/ }));
    await screen.findByLabelText('Message input');
    const fileInput = screen.getByLabelText('Attach files') as HTMLInputElement;
    const file = new File(['file content'], 'spec-note.txt', { type: 'text/plain' });
    await user.upload(fileInput, file);

    await waitFor(() => {
      expect(
        calls.some((c) => c.method === 'POST' && /^\/v1\/blobs\/[^/]+\/complete$/.test(c.path))
      ).toBe(true);
    });

    await user.type(screen.getByLabelText('Message input'), 'With attachment');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(screen.getAllByText('With attachment').length).toBe(1);
      expect(screen.getAllByText('spec-note.txt').length).toBeGreaterThanOrEqual(1);
    });
  }, 15000); // Upload, blob completion and send are three round trips; see the first test above.

  it('sends the read cursor only once the tab is visible', async () => {
    // happy-dom defines visibilityState on the prototype; shadow it with an own property and drop it after.
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      const user = userEvent.setup();
      const { calls } = mountDemoChat();
      const isRead = (c: RecordedCall) => c.method === 'PUT' && /^\/v1\/conversations\/[^/]+\/read$/.test(c.path);
      // Product Team has unread messages for Alex in the fixture.
      await user.click(await screen.findByText('Product Team'));
      expect(await screen.findByRole('heading', { level: 1, name: 'Product Team' })).toBeTruthy();
      await waitFor(() => expect(calls.some((c) => /\/messages/.test(c.path))).toBe(true));
      await new Promise((r) => setTimeout(r, 1200));
      expect(calls.some(isRead)).toBe(false);

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(calls.some(isRead)).toBe(true), { timeout: 3000 });
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  }, 15000); // Sleeps 1.2 s on purpose, then waits up to 3 s: that alone is 4.2 s before the mount.
});
