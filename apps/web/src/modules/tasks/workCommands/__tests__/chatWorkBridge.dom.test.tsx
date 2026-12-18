import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { AccessProvider } from '../../../../api/AccessProvider';
import { demoRuntime } from '../../../../api/demoRuntime';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { ChatModule } from '../../../chat/ChatModule';
import { chatNav } from '../../../chat/state/chatNav';
import { ChatSyncProvider } from '../../../chat/state/useChat';
import { useConnectedWork, type ConnectedWorkController } from '../../connectedWork/useConnectedWork';
import { Providers } from '../../connectedWork/__tests__/harness';

const PRODUCT_TEAM_ID = '6a88a4ca-4c60-5e81-9089-5dd04144f953';
const Q4L_201 = '60427a51-1839-5278-941b-157048370968';

let latestApp: ReturnType<typeof useAchilles> | null = null;
let latestWork: ConnectedWorkController | null = null;

function WorkProbe() {
  latestWork = useConnectedWork();
  return null;
}

function ChatHost() {
  const app = useAchilles();
  latestApp = app;
  useEffect(() => {
    chatNav.setActiveConversationId(PRODUCT_TEAM_ID);
  }, []);
  return (
    <ChatSyncProvider selfUserId={app.currentUser.id}>
      <div className="flex h-screen">
        <ChatModule />
      </div>
      <WorkProbe />
    </ChatSyncProvider>
  );
}

async function findMessageRow(text: RegExp) {
  const textNode = await screen.findByText(text, undefined, { timeout: 8000 });
  const row = textNode.closest<HTMLElement>('[data-message-id]');
  if (!row) throw new Error('message row not found');
  return row;
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
  latestApp = null;
  latestWork = null;
  window.history.replaceState(null, '', '/chat');
});

afterEach(() => cleanup());

describe('Chat Work bridge', () => {
  it('creates work from a message without copying text, links existing work, unlinks safely and opens the deep link', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <ChatHost />
      </Providers>
    );
    const row = await findMessageRow(/Morning team!/);
    expect(within(row).getByRole('button', { name: 'Create work' })).toBeTruthy();
    expect(within(row).getByRole('button', { name: 'Link existing work' })).toBeTruthy();

    await user.click(within(row).getByRole('button', { name: 'Create work' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Create work' })).toBeTruthy();
    await user.type(within(dialog).getByLabelText('Title'), 'Publish launch note');
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await waitFor(() =>
      expect(latestApp!.tasks.filter((task) => task.title === 'Publish launch note')).toHaveLength(1)
    );
    const created = latestApp!.tasks.find((task) => task.title === 'Publish launch note')!;
    expect(created.projectId).toBeUndefined();
    expect(created.assigneeId).toBe(latestApp!.currentUser.id);
    expect(created.reporterId).toBe(latestApp!.currentUser.id);
    expect(created.sourceType).toBe('chat');
    expect(created.sourceModule).toBe('chat');
    expect(created.sourceEntityId).toBe(PRODUCT_TEAM_ID);
    expect(created.sourceLabel).toBe('Chat · #Product Team');
    expect(created.title).not.toContain('Morning team');
    expect(created.notes).toBeUndefined();
    expect(await within(row).findByRole('button', { name: /Open .* in Work/ })).toBeTruthy();

    // A second create from the same message dedups to the existing item.
    await user.click(within(row).getByRole('button', { name: 'Create work' }));
    const secondDialog = await screen.findByRole('dialog');
    await user.type(within(secondDialog).getByLabelText('Title'), 'Duplicate item');
    await user.click(within(secondDialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(latestApp!.tasks.some((task) => task.title === 'Duplicate item')).toBe(false);
    expect(latestApp!.tasks.filter((task) => task.title === 'Publish launch note')).toHaveLength(1);

    // Link existing work: a part-specific reference is stored, then unlinked without deleting either side.
    await user.click(within(row).getByRole('button', { name: 'Link existing work' }));
    const linkDialog = await screen.findByRole('dialog');
    await user.click(within(linkDialog).getByRole('radio', { name: /Q4L-201/ }));
    await user.click(within(linkDialog).getByRole('button', { name: 'Link work' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await within(row).findByRole('button', { name: 'Open Q4L-201 in Work' })).toBeTruthy();
    const link = latestWork!.state.itemLinks.find(
      (entry) => entry.itemId === Q4L_201 && entry.source.partId === row.getAttribute('data-message-id')
    );
    expect(link).toBeDefined();
    expect(link?.source).toMatchObject({
      sourceModule: 'chat',
      resourceType: 'channel',
      resourceId: PRODUCT_TEAM_ID,
      partType: 'message',
    });

    await user.click(within(row).getByRole('button', { name: 'Unlink Q4L-201' }));
    await waitFor(() =>
      expect(within(row).queryByRole('button', { name: 'Open Q4L-201 in Work' })).toBeNull()
    );
    expect(latestApp!.tasks.some((task) => task.id === Q4L_201)).toBe(true);

    // Opening the created item navigates to the shell deep link.
    const openCreated = await within(row).findByRole('button', { name: new RegExp(`Open ${created.key ?? 'WRK'}.* in Work`) });
    await user.click(openCreated);
    await waitFor(() => expect(latestApp!.activeModule).toBe('tasks'));
    expect(window.location.pathname).toBe('/tasks');
    expect(new URLSearchParams(window.location.search).get('item')).toBe(created.id);
  }, 20000);

  it('hides Work actions when the viewer has no task access and shows disabled copies on a server door', async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <Providers options={{ access: { mode: 'api', hybrid: false, capabilities: ['chat'] } }}>
        <ChatHost />
      </Providers>
    );
    const row = await findMessageRow(/Morning team!/);
    // Migrated modules do not include tasks by default, so Work is hidden, never faked.
    expect(within(row).queryByRole('button', { name: 'Create work' })).toBeNull();
    expect(within(row).queryByRole('button', { name: 'Link existing work' })).toBeNull();
    expect(row).toBeTruthy();
    unmount();
    void user;
  }, 20000);

  it('shows disabled Work actions on a server door instead of faking writes', async () => {
    const user = userEvent.setup();
    render(
      <Providers>
        <AccessProvider
          config={{ mode: 'api', hybrid: false }}
          capabilities={['chat', 'tasks']}
          migrated={['chat', 'tasks']}
        >
          <ChatHost />
        </AccessProvider>
      </Providers>
    );
    const row = await findMessageRow(/Morning team!/);
    const create = within(row).getByRole('button', { name: 'Create work' }) as HTMLButtonElement;
    const link = within(row).getByRole('button', { name: 'Link existing work' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(link.disabled).toBe(true);
    expect(create.getAttribute('title')).toContain('server');
    await user.click(create);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(row).toBeTruthy();
  }, 20000);
});
