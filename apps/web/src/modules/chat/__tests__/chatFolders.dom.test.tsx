import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import type { Conversation } from '../../../api/clients/chat';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createAppRuntime } from '../../../api/runtime';
import { SessionGate } from '../../../auth/SessionGate';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { resetAllStores } from '../../../store/resetRegistry';
import { ChatFilterRow, fitChips, moreLabel } from '../ChatFilterRow';
import { ChatFolderDialog } from '../ChatFolderDialog';
import { ChatSidebarSection } from '../ChatSidebarSection';
import { ChatSyncProvider } from '../state/useChat';
import { readFolders, removeFolder, saveFolder } from '../state/chatFolders';

const launch = { id: 'f-1', name: 'Launch', conversationIds: ['c-1', 'c-2'] };
const sales = { id: 'f-2', name: 'Sales', conversationIds: ['c-3'] };

describe('chat folders', () => {
  beforeEach(() => window.localStorage.clear());

  it('keeps folders per user, in the order they were made', () => {
    saveFolder('u-1', launch);
    saveFolder('u-1', sales);
    expect(readFolders('u-1')).toEqual([launch, sales]);
    expect(readFolders('u-2')).toEqual([]);
  });

  it('edits a folder in place', () => {
    saveFolder('u-1', launch);
    saveFolder('u-1', sales);
    saveFolder('u-1', { ...launch, name: 'Q4 launch' });
    expect(readFolders('u-1').map((f) => f.name)).toEqual(['Q4 launch', 'Sales']);
  });

  it('puts a removed folder back where it was', () => {
    saveFolder('u-1', launch);
    saveFolder('u-1', sales);
    const at = removeFolder('u-1', 'f-1');
    expect(readFolders('u-1')).toEqual([sales]);
    saveFolder('u-1', launch, at);
    expect(readFolders('u-1')).toEqual([launch, sales]);
  });

  it('ignores saved data it cannot read', () => {
    window.localStorage.setItem('achilles.chat.folders.v1.u-1', '[{"id":1},null]');
    expect(readFolders('u-1')).toEqual([]);
    window.localStorage.setItem('achilles.chat.folders.v1.u-1', '{oops');
    expect(readFolders('u-1')).toEqual([]);
  });

  it('makes a folder from the dialog once it has a name and a conversation', async () => {
    const user = userEvent.setup();
    const conversations = ['General', 'Design'].map(
      (name, i) => ({ id: `c-${i}`, kind: 'channel', name, peer: null }) as Conversation
    );
    const saved: string[] = [];
    render(
      <TooltipProvider>
        <ChatFolderDialog
          open
          folder={null}
          userId="u-1"
          conversations={conversations}
          usersById={new Map()}
          onSaved={(id) => saved.push(id)}
          onOpenChange={() => {}}
        />
      </TooltipProvider>
    );
    const create = screen.getByRole('button', { name: 'Create folder' }) as HTMLButtonElement;
    expect(screen.getByText('0/20')).toBeTruthy();
    await user.type(screen.getByLabelText('Name'), 'Launch');
    expect(screen.getByText('6/20')).toBeTruthy();
    expect(create.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /Design/ }));
    await user.click(create);
    expect(readFolders('u-1')).toEqual([{ id: saved[0], name: 'Launch', conversationIds: ['c-1'] }]);
  });

  it('drops a conversation the user has left when the folder is saved', async () => {
    const user = userEvent.setup();
    const conversations = [{ id: 'c-1', kind: 'channel', name: 'General', peer: null } as Conversation];
    render(
      <TooltipProvider>
        <ChatFolderDialog
          open
          folder={launch}
          userId="u-1"
          conversations={conversations}
          usersById={new Map()}
          onSaved={() => {}}
          onOpenChange={() => {}}
        />
      </TooltipProvider>
    );
    expect(screen.getByText(/1 selected/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(readFolders('u-1')).toEqual([{ ...launch, conversationIds: ['c-1'] }]);
  });
});

describe('chat folders in the sidebar', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetAllStores();
  });
  afterEach(cleanup);

  function renderSidebar() {
    const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, createDemoRuntime());
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/chat', search: '' }}>
            <ChatSyncProvider selfUserId={usersFixture[0].id}>
              <ChatSidebarSection />
            </ChatSyncProvider>
          </SessionGate>
        </TooltipProvider>
      </QueryClientProvider>
    );
  }

  const chip = (name: string) => within(screen.getByRole('group', { name: 'Filter conversations' })).getByRole('button', { name }) as HTMLButtonElement;

  it('opens a new folder with all of its chats even when Unread was on, and switches between folders and filters', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByRole('button', { name: /General/ });

    await user.click(chip('Unread'));
    expectAbsent(screen.queryByRole('button', { name: /General/ }));

    await user.click(screen.getByRole('button', { name: 'New folder' }));
    await user.type(screen.getByLabelText('Name'), 'Launch');
    await user.click(screen.getByRole('checkbox', { name: /General/ }));
    await user.click(screen.getByRole('button', { name: 'Create folder' }));

    // The read chat in the new folder is listed, not hidden behind the Unread filter.
    expect(await screen.findByRole('button', { name: /General/ })).toBeTruthy();
    expectAbsent(screen.queryByText('This folder is empty'));
    expect(chip('Launch').getAttribute('aria-pressed')).toBe('true');
    expect(chip('Unread').getAttribute('aria-pressed')).toBe('false');

    await user.click(chip('All'));
    expect(chip('Launch').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /Engineering/ })).toBeTruthy();

    await user.click(chip('Launch'));
    expectAbsent(screen.queryByRole('button', { name: /Engineering/ }));
    expect(screen.getByRole('button', { name: /General/ })).toBeTruthy();
  });

  it('puts focus on the new folder after Create and on the line\'s end after Delete', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByRole('button', { name: /General/ });

    await user.click(screen.getByRole('button', { name: 'New folder' }));
    await user.type(screen.getByLabelText('Name'), 'Launch');
    await user.click(screen.getByRole('checkbox', { name: /General/ }));
    await user.click(screen.getByRole('button', { name: 'Create folder' }));
    await waitFor(() => expect(document.activeElement).toBe(chip('Launch')));

    // The pencil that opened the dialog goes with the folder, so focus needs a new home.
    await user.click(screen.getByRole('button', { name: 'Edit folder Launch' }));
    await user.click(screen.getByRole('button', { name: /Delete/ }));
    await waitFor(() => expect(document.activeElement).toBe(chip('New folder')));
    expect(readFolders(usersFixture[0].id)).toEqual([]);
  });

  it('keeps the dialog open when Enter is pressed in the conversation search', async () => {
    const user = userEvent.setup();
    const saved: string[] = [];
    let closed = 0;
    const conversations = ['General', 'Design'].map(
      (name, i) => ({ id: `c-${i}`, kind: 'channel', name, peer: null }) as Conversation
    );
    render(
      <TooltipProvider>
        <ChatFolderDialog
          open
          folder={null}
          userId="u-1"
          conversations={conversations}
          usersById={new Map()}
          onSaved={(id) => saved.push(id)}
          onOpenChange={() => (closed += 1)}
        />
      </TooltipProvider>
    );
    await user.type(screen.getByLabelText('Name'), 'Launch');
    await user.click(screen.getByRole('checkbox', { name: /Design/ }));
    await user.type(screen.getByPlaceholderText('Search conversations'), 'Gen{Enter}');
    expect(saved).toEqual([]);
    expect(closed).toBe(0);
    expect(readFolders('u-1')).toEqual([]);
    expect(screen.getByRole('checkbox', { name: /General/ })).toBeTruthy();
  });
});

describe('filter chips on one line', () => {
  // All, Unread, Groups, DMs are 30 each, then folders 50, 60, 70; + is 28 and More is 50.
  const widths = (folders: number[]) => [30, 30, 30, 30, ...folders, 28, 50];

  it('shows every chip and + when they fit', () => {
    expect(fitChips(400, widths([50, 60, 70]), 0, 0)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('fills the line in order and moves the rest behind More', () => {
    // 50 for More leaves 200: the four filters and the first folder.
    expect(fitChips(250, widths([50, 60, 70]), 0, 0)).toEqual([0, 1, 2, 3, 4]);
  });

  it('keeps the chosen chip on the line, even a folder at the end', () => {
    // More 50 + the open folder 70 leave 80: only All and Unread fit beside it.
    expect(fitChips(200, widths([50, 60, 70]), 0, 6)).toEqual([0, 1, 6]);
  });

  it('counts the gap between chips', () => {
    expect(fitChips(200, widths([50]), 10, 0)).toEqual([0, 1, 2]);
    expect(fitChips(200, widths([50]), 0, 0)).toEqual([0, 1, 2, 3, 4]);
  });
});

describe('filter chips after a rename', () => {
  // Chips measure 10 px a letter plus 20 px of padding; the line is 340 px wide.
  const realOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const realClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return (this.textContent ?? '').length * 10 + 20;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 340 });
  });
  afterEach(() => {
    cleanup();
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    if (realOffset) Object.defineProperty(proto, 'offsetWidth', realOffset);
    else delete proto.offsetWidth;
    if (realClient) Object.defineProperty(proto, 'clientWidth', realClient);
    else delete proto.clientWidth;
  });

  const row = (name: string) => (
    <TooltipProvider>
      <ChatFilterRow
        filter="all"
        folders={[{ id: 'f-1', name, conversationIds: ['c-1'] }]}
        activeFolder={null}
        onFilter={() => {}}
        onFolder={() => {}}
        onEditFolder={() => {}}
        onNewFolder={() => {}}
      />
    </TooltipProvider>
  );

  it('measures again when a folder is renamed, so a longer name moves behind More', () => {
    const { rerender } = render(row('Ops'));
    const line = () => within(screen.getByRole('group', { name: 'Filter conversations' }));
    expect(line().getByRole('button', { name: 'Ops' })).toBeTruthy();

    rerender(row('Operations team'));
    expectAbsent(line().queryByRole('button', { name: 'Operations team' }));
    expect(line().getByRole('button', { name: 'More: 1 folder' })).toBeTruthy();
  });

  it('names what More holds', () => {
    expect(moreLabel(2, 0)).toBe('More: 2 filters');
    expect(moreLabel(1, 3)).toBe('More: 1 filter and 3 folders');
  });
});
