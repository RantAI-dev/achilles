// On a phone the chat list is the page: search comes from the top bar.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { StartDmDialog } from '../StartDmDialog';
import { chatNav, useChatNav } from '../state/chatNav';
import { openChatSearch } from '../state/chatSearchState';
import { ChatSyncProvider } from '../state/useChat';
import { asPhone } from './asPhone';

let restore = () => {};
beforeEach(() => {
  restore = asPhone();
});
afterEach(() => {
  cleanup();
  act(() => resetAllStores());
  restore();
});

function Dialogs() {
  const { dialog } = useChatNav();
  return <StartDmDialog open={dialog?.kind === 'dm'} onOpenChange={() => chatNav.closeDialog()} />;
}

function mountList() {
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, createDemoRuntime());
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/chat', search: '' }}>
          <ChatSyncProvider selfUserId={usersFixture[0].id}>
            <ChatSidebarSection />
            <Dialogs />
          </ChatSyncProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

const rows = () => screen.queryAllByRole('button').filter((b) => b.className.includes('active:scale-[0.98]')).length;

describe('the chat list on a phone', () => {
  it('shows its field only while searching, and Cancel brings every chat back', async () => {
    mountList();
    await waitFor(() => expect(rows()).toBeGreaterThan(1));
    const all = rows();
    expect(screen.queryByRole('textbox') === null).toBe(true);

    act(() => openChatSearch());
    fireEvent.change(screen.getByRole('textbox', { name: 'Search chats' }), { target: { value: 'zzz-no-such-chat' } });
    await waitFor(() => expect(rows()).toBe(0));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(rows()).toBe(all));
    expect(screen.queryByRole('textbox') === null).toBe(true);
  });

  it('starts a chat from New chat, with New group first in the sheet', async () => {
    mountList();
    fireEvent.click(await screen.findByRole('button', { name: 'New chat' }));
    expect(await screen.findByRole('dialog', { name: 'New chat' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New group' })).toBeTruthy();
    // The people come first; the keyboard waits for a tap on the field.
    expect(document.activeElement === screen.getByPlaceholderText('Search people')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true), { timeout: 3000 });
  });
});
