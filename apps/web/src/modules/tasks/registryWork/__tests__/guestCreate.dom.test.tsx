import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import type { Conversation } from '../../../../api/clients/chat';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { SEED_PROJECTS, SEED_TASKS, SEED_USERS } from '../../../../data/seedData';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { ChatWorkProvider, useChatMessageWorkMenu } from '../../../chat/ChatWorkBridge';
import { Providers } from '../../connectedWork/__tests__/harness';
import { WorkShell } from '../../workShell/WorkShell';

let app: ReturnType<typeof useAchilles>;
function Probe() {
  app = useAchilles();
  return null;
}

const GUEST = SEED_USERS.find((user) => user.orgRole === 'guest')!;
const PILOT = SEED_PROJECTS.find((project) => project.key === 'ENT')!;
const OWN = SEED_TASKS.find((task) => task.projectId === PILOT.id && task.assigneeId === GUEST.id)!;

const projectsOffered = (dialog: HTMLElement) =>
  [...(within(dialog).getByLabelText('Project') as HTMLSelectElement).options].map((option) => option.textContent);

async function asGuest() {
  await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
  act(() => app.switchCurrentUser(GUEST.id));
  await waitFor(() => expect(app.currentUser.id).toBe(GUEST.id));
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
});

// The demo session is shared by every file in the process: a test that acts as a guest must hand it back.
afterEach(() => {
  cleanup();
  demoRuntime!.fetch.reset();
  window.history.replaceState(null, '', '/');
});

describe('A guest in an invited project', () => {
  it('gets no project in New work and no way to add a child', async () => {
    window.history.replaceState(null, '', '/tasks?view=all');
    render(<Providers><Probe /><WorkShell /></Providers>);
    await asGuest();
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    const row = await screen.findByRole('button', { name: OWN.title });
    expect(screen.queryByRole('button', { name: `Add child to ${OWN.key}` }) === null).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'New work' }));
    const dialog = await screen.findByRole('dialog', { name: 'New work' });
    expect(projectsOffered(dialog)).toEqual(['No project']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true));

    fireEvent.click(row);
    const aside = await screen.findByRole('complementary', { name: `${OWN.key} details` });
    expect(within(aside).queryByRole('button', { name: 'Add child' }) === null).toBe(true);
  }, 20000);

  it('gets no project from a chat message', async () => {
    window.history.replaceState(null, '', '/chat');
    function Message() {
      const menu = useChatMessageWorkMenu('msg-1');
      return <button type="button" onClick={() => menu?.onCreate?.()}>Open create</button>;
    }
    const conversation = { id: 'room-1', kind: 'channel', name: 'Room' } as unknown as Conversation;
    render(<Providers><Probe /><ChatWorkProvider conversation={conversation}><Message /></ChatWorkProvider></Providers>);
    await asGuest();
    fireEvent.click(await screen.findByRole('button', { name: 'Open create' }));
    expect(projectsOffered(await screen.findByRole('dialog'))).toEqual(['No project']);
  }, 20000);

  it('can add work of their own but none to the project', async () => {
    render(<Providers><Probe /></Providers>);
    await asGuest();
    let refused = 'unset';
    let own = '';
    act(() => {
      refused = app.addTask({ title: 'In the project', projectId: PILOT.id, assigneeId: GUEST.id });
      own = app.addTask({ title: 'Of their own', projectId: undefined, assigneeId: GUEST.id });
    });
    expect(refused).toBe('');
    expect(app.tasks.some((task) => task.title === 'In the project')).toBe(false);
    expect(app.tasks.find((task) => task.id === own)?.title).toBe('Of their own');
  });
});
