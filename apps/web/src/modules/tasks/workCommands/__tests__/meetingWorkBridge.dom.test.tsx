import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { SEED_PROJECTS, SEED_USERS } from '../../../../data/seedData';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { MeetingNotesPanel } from '../../../meetings/MeetingNotesPanel';
import { MeetingSidePanelDrawer, type MeetingPanel } from '../../../meetings/MeetingSidePanel';
import type { MeetingActionItem } from '../../../../types/achilles';
import { Providers } from '../../connectedWork/__tests__/harness';
import type { MeetingNotes } from '../../../meetings/state/meetingNotes';

const ALEX = SEED_USERS[0];
const JORDAN = SEED_USERS[1];
const Q4L = SEED_PROJECTS.find((project) => project.key === 'Q4L')!;
const Q4L_201 = '60427a51-1839-5278-941b-157048370968';

let latestApp: ReturnType<typeof useAchilles> | null = null;

function notesWith(action: MeetingActionItem, projectId?: string): MeetingNotes {
  return {
    transcript: [],
    executiveSummary: 'Meeting summary',
    keyDecisions: [],
    actionItems: [action],
    projectId,
  };
}

function MeetingHarness({
  notes,
  isGuest = false,
  meetingId = 'mtg-1',
  meetingTitle = 'Q4 go-to-market sync',
}: {
  notes: MeetingNotes;
  isGuest?: boolean;
  meetingId?: string;
  meetingTitle?: string;
}) {
  const app = useAchilles();
  latestApp = app;
  return (
    <MeetingNotesPanel
      meetingId={meetingId}
      meetingTitle={meetingTitle}
      isIdle={false}
      notes={notes}
      isGuest={isGuest}
      getUserById={app.getUserById}
    />
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
  latestApp = null;
  window.history.replaceState(null, '', '/meetings');
});

afterEach(() => cleanup());

describe('Meetings action item Work bridge', () => {
  it('prefills title, PIC, due and project from the action, creates once, links/unlinks and keeps the legacy push deduped', async () => {
    const user = userEvent.setup();
    const action: MeetingActionItem = {
      id: 'act-1',
      title: 'Send launch recap',
      assigneeId: JORDAN.id,
      dueDate: '2026-12-04',
    };
    render(
      <Providers>
        <MeetingHarness notes={notesWith(action, Q4L.id)} />
      </Providers>
    );

    await user.click(await screen.findByRole('button', { name: 'Create work' }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('Title') as HTMLInputElement).value).toBe('Send launch recap');
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe(Q4L.id);
    expect((within(dialog).getByLabelText('Assignee') as HTMLSelectElement).value).toBe(JORDAN.id);
    expect((within(dialog).getByLabelText('Due date') as HTMLInputElement).value).toBe('2026-12-04');
    expect(within(dialog).getByText(/Q4 Launch · Company project/)).toBeTruthy();

    await user.selectOptions(within(dialog).getByLabelText('Project'), '');
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe('');
    expect(within(dialog).getByText(/Personal work/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));

    await waitFor(() =>
      expect(latestApp!.tasks.filter((task) => task.title === 'Send launch recap')).toHaveLength(1)
    );
    const created = latestApp!.tasks.find((task) => task.title === 'Send launch recap')!;
    expect(created.projectId).toBeUndefined();
    expect(created.assigneeId).toBe(JORDAN.id);
    expect(created.reporterId).toBe(ALEX.id);
    expect(created.sourceType).toBe('meetings');
    expect(created.sourceModule).toBe('meetings');
    expect(created.sourceEntityId).toBe('mtg-1');
    expect(created.sourceLabel).toBe('Q4 go-to-market sync');
    expect(created.notes).toBeUndefined();
    expect(await screen.findByRole('button', { name: /Open .* in Work/ })).toBeTruthy();

    // The legacy one-click push now uses the same source event and does not create a second item.
    const pushed = await screen.findByRole('button', { name: 'Pushed to Tasks' });
    await user.click(pushed);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(latestApp!.tasks.filter((task) => task.title === 'Send launch recap')).toHaveLength(1);

    // Link existing work and unlink without deleting either side.
    await user.click(screen.getByRole('button', { name: 'Link existing work' }));
    const linkDialog = await screen.findByRole('dialog');
    await user.click(within(linkDialog).getByRole('radio', { name: /Q4L-201/ }));
    await user.click(within(linkDialog).getByRole('button', { name: 'Link work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(await screen.findByRole('button', { name: 'Open Q4L-201 in Work' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Unlink Q4L-201' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: 'Open Q4L-201 in Work' }))
    );
    expect(latestApp!.tasks.some((task) => task.id === Q4L_201)).toBe(true);
  }, 20000);

  it('defaults to No project instead of the first visible project when the meeting has none', async () => {
    const user = userEvent.setup();
    const action: MeetingActionItem = {
      id: 'act-2',
      title: 'Follow up with pilot',
      assigneeId: JORDAN.id,
      dueDate: '2026-12-05',
    };
    render(
      <Providers>
        <MeetingHarness notes={notesWith(action)} />
      </Providers>
    );
    await user.click(await screen.findByRole('button', { name: 'Create work' }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('Project') as HTMLSelectElement).value).toBe('');
    expect((within(dialog).getByLabelText('Assignee') as HTMLSelectElement).value).toBe(JORDAN.id);
    await user.click(within(dialog).getByRole('button', { name: 'Create work' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    const created = latestApp!.tasks.find((task) => task.title === 'Follow up with pilot')!;
    expect(created.projectId).toBeUndefined();
    expect(created.assigneeId).toBe(JORDAN.id);
  });

  it('offers no meeting Work controls to guests', async () => {
    const action: MeetingActionItem = {
      id: 'act-3',
      title: 'Guest-visible action',
      assigneeId: JORDAN.id,
      dueDate: '2026-12-06',
    };
    render(
      <Providers>
        <MeetingHarness notes={notesWith(action, Q4L.id)} isGuest />
      </Providers>
    );
    expect(await screen.findByText('Guest-visible action')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Create work' }));
    expectAbsent(screen.queryByRole('button', { name: 'Link existing work' }));
    expectAbsent(screen.queryByRole('button', { name: 'Push to Tasks' }));
  });

  it('keeps the demo day for meeting action due dates in demo mode', async () => {
    setSystemTime(new Date('2027-03-15T12:00:00.000Z'));
    try {
      const action: MeetingActionItem = {
        id: 'act-demo-day',
        title: 'Demo today action',
        assigneeId: JORDAN.id,
        dueDate: '2026-12-01',
      };
      render(
        <Providers>
          <MeetingHarness notes={notesWith(action, Q4L.id)} />
        </Providers>
      );
      const card = (await screen.findByText('Demo today action')).closest('[data-meeting-action-id]') as HTMLElement;
      expect(within(card).getByText('Today')).toBeTruthy();
    } finally {
      setSystemTime();
    }
  });

  it('portals Create work and Link existing work into the notes sheet, closes only the dialog on Escape, and restores focus', async () => {
    const user = userEvent.setup();
    const action: MeetingActionItem = {
      id: 'act-sheet',
      title: 'Sheet action item',
      assigneeId: JORDAN.id,
      dueDate: '2026-12-05',
    };
    function SheetHarness() {
      const app = useAchilles();
      latestApp = app;
      const [panel, setPanel] = useState<MeetingPanel | null>('notes');
      return (
        <MeetingSidePanelDrawer
          panel={panel}
          onClose={() => setPanel(null)}
          participants={<div>People</div>}
          chat={<div>Chat</div>}
          notes={
            <MeetingNotesPanel
              meetingId="mtg-sheet"
              meetingTitle="Sheet sync"
              isIdle={false}
              notes={notesWith(action, Q4L.id)}
              isGuest={false}
              getUserById={app.getUserById}
            />
          }
        />
      );
    }
    render(
      <Providers>
        <SheetHarness />
      </Providers>
    );

    const createOpener = await screen.findByRole('button', { name: 'Create work' });
    const drawer = createOpener.closest('[data-vaul-drawer]') as HTMLElement;
    expect(drawer !== null).toBe(true);

    createOpener.focus();
    fireEvent.click(createOpener);
    const createDialog = await screen.findByRole('dialog', { name: 'Create work' });
    expect(drawer.contains(createDialog)).toBe(true);
    const titleInput = within(createDialog).getByLabelText('Title') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement === titleInput).toBe(true));
    await user.type(titleInput, ' updated');
    expect(titleInput.value).toBe('Sheet action item updated');
    fireEvent.keyDown(titleInput, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create work' }) === null).toBe(true));
    expect(screen.getByRole('button', { name: 'Close notes' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement === createOpener).toBe(true));

    const linkOpener = screen.getByRole('button', { name: 'Link existing work' });
    linkOpener.focus();
    fireEvent.click(linkOpener);
    const linkDialog = await screen.findByRole('dialog', { name: 'Link existing work' });
    expect(drawer.contains(linkDialog)).toBe(true);
    const searchInput = within(linkDialog).getByLabelText('Search work') as HTMLInputElement;
    await user.click(searchInput);
    await user.type(searchInput, 'Q4L');
    expect(searchInput.value).toBe('Q4L');
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Link existing work' }) === null).toBe(true));
    expect(screen.getByRole('button', { name: 'Close notes' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement === linkOpener).toBe(true));
  }, 20000);
});
