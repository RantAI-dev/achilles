import { expectAbsent } from '../../../../test/expectAbsent';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoRuntime } from '../../../../api/demoRuntime';
import { resetAllStores } from '../../../../store/resetRegistry';
import { useAchilles } from '../../../../store/AchillesContext';
import { useCalendarUiStore } from '../../../../store/calendarUiStore';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import { ItemResources } from '../ItemResources';
import { WorkItemInspector } from '../../workShell/WorkItemInspector';
import { useWorkTeams } from '../../workTeams/useWorkTeams';
import { Providers, type RecordedCall } from './harness';

const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const Q4L_201 = '60427a51-1839-5278-941b-157048370968';
const PROJECT_ID = 'cd2950df-214e-5dc4-9888-99cb2f27d926';

const project: TaskProject = {
  id: PROJECT_ID,
  key: 'Q4L',
  name: 'Q4 Launch',
  color: '#000',
  description: '',
  leadId: ALEX,
  memberIds: [],
  visibility: 'company',
};

function baseTask(values: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'connected-task',
    key: 'Q4L-209',
    title: 'Checkout visual regression',
    completed: false,
    status: 'todo',
    dueDate: '2026-12-14',
    publishDate: '2026-12-15',
    bucket: 'upcoming',
    priority: 'medium',
    sourceType: 'docs',
    sourceLabel: 'Q4 Product Launch Plan',
    sourceModule: 'workspace',
    sourceEntityId: '5006adc9-ab6f-58c6-9997-b44aacfa4ef0',
    assigneeId: ALEX,
    reporterId: ALEX,
    projectId: PROJECT_ID,
    ...values,
  };
}

let latestApp: ReturnType<typeof useAchilles> | null = null;

function TaskHost({ item, itemId }: { item?: TaskItem; itemId?: string }) {
  const app = useAchilles();
  const teams = useWorkTeams();
  latestApp = app;
  const resolved = item ?? app.tasks.find((row) => row.id === itemId);
  if (!resolved) return null;
  return (
    <ItemResources
      item={resolved}
      teams={teams}
      items={app.tasks}
      projects={app.projects}
      open={() => {}}
      inContext={(task, key) => task.projectId === key.slice('project:'.length)}
    />
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  latestApp = null;
});

afterEach(() => cleanup());

describe('ItemResources', () => {
  it('shows the visible source, links and unlinks a resource without deleting it, and schedules a real Calendar block', async () => {
    const user = userEvent.setup();
    const recorded: RecordedCall[] = [];
    render(
      <Providers options={{ recorded }}>
        <TaskHost itemId={Q4L_201} />
      </Providers>
    );

    const source = await screen.findByRole('button', { name: /Q4 Product Launch Plan/ });
    expect(source).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'From Drive' }));
    expect(await screen.findByText(/Attach to Q4L-201/)).toBeTruthy();
    const attachFileBtn = screen.getByRole('button', { name: 'Attach file' }) as HTMLButtonElement;
    expect(attachFileBtn.disabled).toBe(true);
    await user.click(await screen.findByRole('radio', { name: /Team Onboarding Guide/ }));
    expect(attachFileBtn.disabled).toBe(false);
    await user.click(attachFileBtn);

    expect(await screen.findByRole('button', { name: /^Team Onboarding Guide/ })).toBeTruthy();
    expect(
      recorded.filter((call) => call.method === 'POST' && call.path.includes('/v1/calendar/events'))
    ).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Show dates in My calendar' }));
    expect(await screen.findByRole('button', { name: 'Hide my markers' })).toBeTruthy();
    expect(
      recorded.filter((call) => call.method === 'POST' && call.path.includes('/v1/calendar/events'))
    ).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Unlink Team Onboarding Guide' }));
    await waitFor(() =>
      expectAbsent(screen.queryByRole('button', { name: /^Team Onboarding Guide/ }))
    );
    const docResponse = await demoRuntime!.fetch(
      '/v1/workspace/assets/59cd5757-90e0-5c1d-b6c4-0d478fabfd8c',
      { method: 'GET' }
    );
    expect(docResponse.status).toBe(200);

    await user.click(screen.getByRole('button', { name: 'Schedule time' }));
    const dateInput = await screen.findByLabelText('Date');
    fireEvent.change(dateInput, { target: { value: '2026-12-13' } });
    fireEvent.change(screen.getByLabelText('Starts'), { target: { value: '13:00' } });
    fireEvent.change(screen.getByLabelText('Duration (minutes)'), { target: { value: '45' } });
    await user.click(screen.getByRole('button', { name: 'Save to Calendar' }));

    expect(await screen.findByRole('button', { name: 'Open in Calendar' })).toBeTruthy();
    const eventPosts = recorded.filter(
      (call) => call.method === 'POST' && call.path.includes('/v1/calendar/events')
    );
    expect(eventPosts).toHaveLength(1);
    const body = eventPosts[0].body as Record<string, unknown>;
    expect(body.layer).toBe('personal');
    expect(body.attendeeIds).toEqual([]);
    expect(body.durationMinutes).toBe(45);
    expect(body.startLocal).toBe('2026-12-13T13:00:00');
    expect(String(body.title)).toContain('Review Q4 Product Launch Plan timeline section');
    expectAbsent(screen.queryByRole('button', { name: 'Schedule time' }));
    expect(latestApp!.tasks.find((row) => row.id === Q4L_201)?.dueDate).toBe('2026-12-01');
    expect(latestApp!.tasks.find((row) => row.id === Q4L_201)?.publishDate).toBeUndefined();

    await user.click(screen.getByRole('button', { name: 'Open in Calendar' }));
    expect(latestApp!.activeModule).toBe('calendar');
    expect(useCalendarUiStore.getState().selectedDate).toBe('2026-12-13');
  });

  it('never reveals a source the viewer cannot read', async () => {
    const item = baseTask({
      sourceEntityId: '00000000-0000-4000-8000-000000000999',
      sourceLabel: 'Secret private doc',
    });
    render(
      <Providers>
        <TaskHost item={item} />
      </Providers>
    );
    expect(await screen.findByText('Restricted source')).toBeTruthy();
    expectAbsent(screen.queryByText('Secret private doc'));
    expectAbsent(screen.queryByText(/00000000-0000-4000-8000-000000000999/));
  });

  it('shows a restricted source when Workspace permission is hidden', async () => {
    const item = baseTask();
    render(
      <Providers options={{ access: { capabilities: ['calendar'] } }}>
        <TaskHost item={item} />
      </Providers>
    );
    expect(await screen.findByText('Restricted source')).toBeTruthy();
    expectAbsent(screen.queryByText('Q4 Product Launch Plan'));
  });

  it('uploads a file to demo Drive, shares viewer access with work people, previews, and unlinks without deleting', async () => {
    const user = userEvent.setup();
    const PEER = 'bbe2cf7c-b6d5-565d-80bc-6c8ba52fdf2e';
    const recorded: RecordedCall[] = [];
    const item = baseTask({
      id: 'upload-task',
      key: 'Q4L-215',
      sourceModule: undefined,
      sourceEntityId: undefined,
      assigneeId: PEER,
      reporterId: ALEX,
      watcherIds: [],
    });
    render(
      <Providers options={{ recorded }}>
        <TaskHost item={item} />
      </Providers>
    );

    const peerUser = latestApp!.users.find((u) => u.id === PEER)!;
    expect(peerUser).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Upload' }));
    expect(await screen.findByText(/Upload files to Q4L-215/)).toBeTruthy();
    const shareBox = screen.getByRole('checkbox', { name: 'Let people on this work open the file' });
    expect(shareBox.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(new RegExp(`Viewer access for ${peerUser.name}`))).toBeTruthy();
    expect(
      screen.getAllByText(
        /They keep access after they leave the project, until it is removed in Drive\./,
      ),
    ).toHaveLength(1);

    const fileInput = screen.getByLabelText('Choose files to upload');
    const file = new File(['hello demo file'], 'release-notes.txt', { type: 'text/plain' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const previewButton = await screen.findByRole('button', { name: 'Preview release-notes.txt' }, { timeout: 10000 });
    expect(previewButton.textContent).toContain('TXT');
    expect(previewButton.textContent).toContain(`Added by ${latestApp!.currentUser.name}`);

    await waitFor(() => {
      const grantCalls = recorded.filter(
        (call) => call.method === 'POST' && /\/v1\/workspace\/assets\/[^/]+\/grants$/.test(call.path)
      );
      expect(grantCalls).toHaveLength(1);
      expect((grantCalls[0]!.body as Record<string, unknown>).role).toBe('viewer');
    });

    await user.click(previewButton);
    expect(await screen.findByRole('button', { name: 'Open in Drive' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));

    await user.click(screen.getByRole('button', { name: 'Unlink release-notes.txt' }));
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Preview release-notes.txt' })));
    expect(screen.getByText(/file was not deleted/i)).toBeTruthy();
    // Item 11: focus returns to the Attach trigger after unlinking the last row.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Attach' })));

    // Confirm the uploaded file still exists in Drive after unlinking.
    const driveList = await demoRuntime!.fetch('/v1/workspace/assets?view=my_drive&limit=50', { method: 'GET' });
    const listJson = (await driveList.json()) as { data: { title: string }[] };
    expect(listJson.data.some((row) => row.title === 'release-notes.txt')).toBe(true);
  }, 20000);

  it('searches Drive files and defaults sharing off for From Drive picks', async () => {
    const user = userEvent.setup();
    const SARAH = '5359d65d-a5ba-54a7-98b8-1678f5c76e0d';
    const item = baseTask({
      id: 'drive-pick-task',
      key: 'Q4L-216',
      sourceModule: undefined,
      sourceEntityId: undefined,
      assigneeId: SARAH,
      reporterId: ALEX,
    });
    render(
      <Providers>
        <TaskHost item={item} />
      </Providers>
    );

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'From Drive' }));
    expect(await screen.findByText(/Attach to Q4L-216/)).toBeTruthy();
    const search = screen.getByLabelText('Search Drive files');
    await user.type(search, 'Onboarding');
    const radio = await screen.findByRole('radio', { name: /Team Onboarding Guide/ });
    await user.click(radio);
    const shareBox = screen.queryByRole('checkbox', { name: 'Let people on this work open the file' });
    if (shareBox) {
      expect(shareBox.getAttribute('aria-checked')).toBe('false');
    }
    const attachBtn = screen.getByRole('button', { name: 'Attach file' }) as HTMLButtonElement;
    expect(attachBtn.disabled).toBe(false);
    await user.click(attachBtn);
    expect(await screen.findByRole('button', { name: /^Team Onboarding Guide/ })).toBeTruthy();
  }, 20000);

  it('asks before sharing a dropped file, and shares it only with people who can open the work', async () => {
    const user = userEvent.setup();
    const recorded: RecordedCall[] = [];
    const item = baseTask({
      id: 'drop-video-task',
      key: 'Q4L-217',
      sourceModule: undefined,
      sourceEntityId: undefined,
      assigneeId: ALEX,
      reporterId: ALEX,
    });
    const view = render(
      <Providers options={{ recorded }}>
        <TaskHost item={item} />
      </Providers>
    );
    await screen.findByRole('region', { name: 'Linked resources' });
    const member = latestApp!.users.find((u) => u.id !== ALEX && u.orgRole === 'member')!;
    // The guest still reports the item but cannot open it: it is in a project of the whole company.
    const guest = latestApp!.users.find((u) => u.orgRole === 'guest')!;
    view.rerender(
      <Providers options={{ recorded }}>
        <TaskHost item={{ ...item, assigneeId: member.id, reporterId: guest.id }} />
      </Providers>
    );
    const grants = () => recorded.filter((call) => call.method === 'POST' && call.path.endsWith('/grants'));

    const linkedSection = await screen.findByRole('region', { name: 'Linked resources' });
    const attachmentsSection = await screen.findByRole('region', { name: 'Attachments' });
    const video = new File(['fake-mp4-bytes'], 'walkthrough.mp4', { type: 'video/mp4' });
    // Dropping on Linked resources does not open the Upload dialog.
    fireEvent.drop(linkedSection, {
      dataTransfer: {
        types: ['Files'],
        files: [video],
      },
    });
    expectAbsent(screen.queryByRole('dialog'));

    fireEvent.drop(attachmentsSection, {
      dataTransfer: {
        types: ['Files'],
        files: [video],
      },
    });

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('walkthrough.mp4');
    expect(dialog.textContent).toContain(member.name);
    expect(dialog.textContent).not.toContain(guest.name);
    expect(recorded.some((call) => call.path === '/v1/workspace/uploads')).toBe(false);
    await user.click(screen.getByRole('checkbox', { name: 'Let people on this work open the file' }));
    await user.click(screen.getByRole('button', { name: 'Upload' }));

    const previewButton = await screen.findByRole('button', { name: 'Preview walkthrough.mp4' }, { timeout: 10000 });
    expect(previewButton.textContent).toContain('MP4');
    expect(grants()).toHaveLength(0);

    fireEvent.drop(attachmentsSection, {
      dataTransfer: { types: ['Files'], files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    });
    await screen.findByRole('dialog');
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    await screen.findByRole('button', { name: 'Preview notes.txt' }, { timeout: 10000 });
    await waitFor(() => expect(grants().map((call) => (call.body as { email: string }).email)).toEqual([member.email]));
  }, 20000);

  it('shows a locked row without title for a trashed linked Drive document and hides Unlink for a demo guest', async () => {
    const user = userEvent.setup();
    const DOC_ID = '59cd5757-90e0-5c1d-b6c4-0d478fabfd8c';
    const view = render(
      <Providers>
        <TaskHost itemId={Q4L_201} />
      </Providers>
    );

    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'From Drive' }));
    await user.click(await screen.findByRole('radio', { name: /Team Onboarding Guide/ }));
    await user.click(screen.getByRole('button', { name: 'Attach file' }));
    expect(await screen.findByRole('button', { name: /^Team Onboarding Guide/ })).toBeTruthy();

    // Trash the Drive doc and remount TaskHost inside the same Providers (preserving connectedWork store).
    const trashRes = await demoRuntime!.fetch(`/v1/workspace/assets/${DOC_ID}/trash`, { method: 'POST' });
    expect(trashRes.status).toBe(200);
    view.rerender(
      <Providers>
        <TaskHost itemId={Q4L_201} key="after-trash" />
      </Providers>
    );
    expect(await screen.findByText('Restricted file')).toBeTruthy();
    expectAbsent(screen.queryByText('Team Onboarding Guide'));

    // Restore doc and switch to a demo guest -> no Attach or Unlink buttons.
    await demoRuntime!.fetch(`/v1/workspace/assets/${DOC_ID}/restore`, { method: 'POST' });
    const guest = latestApp!.users.find((u) => u.orgRole === 'guest')!;
    latestApp!.switchCurrentUser(guest.id);
    await waitFor(() => expect(latestApp!.currentUser.orgRole).toBe('guest'));
    expectAbsent(screen.queryByRole('button', { name: 'Attach' }));
    expectAbsent(screen.queryByRole('button', { name: /^Unlink / }));
  }, 20000);

  it('orders Attachments between Description and Acceptance criteria, splits files from docs, and moves focus from the top shortcut', async () => {
    const user = userEvent.setup();
    function InspectorHost() {
      const app = useAchilles();
      const teams = useWorkTeams();
      latestApp = app;
      const item = app.tasks.find((row) => row.id === Q4L_201);
      return (
        <WorkItemInspector
          item={item}
          itemId={Q4L_201}
          onClose={() => {}}
          teams={teams}
          items={app.tasks}
          projects={app.projects}
          open={() => {}}
          inContext={(task, key) => task.projectId === key.slice('project:'.length)}
        />
      );
    }

    render(
      <Providers>
        <InspectorHost />
      </Providers>
    );

    const aside = await screen.findByRole('complementary');
    const descriptionHeading = within(aside).getByRole('heading', { name: 'Description' });
    const attachmentsSection = within(aside).getByRole('region', { name: 'Attachments' });
    const acceptanceHeading = within(aside).getByRole('heading', { name: 'Acceptance criteria' });
    const linkedSection = within(aside).getByRole('region', { name: 'Linked resources' });

    // Section order: Description -> Attachments -> Acceptance criteria -> Linked resources.
    expect(
      Boolean(descriptionHeading.compareDocumentPosition(attachmentsSection) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(
      Boolean(attachmentsSection.compareDocumentPosition(acceptanceHeading) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);
    expect(
      Boolean(acceptanceHeading.compareDocumentPosition(linkedSection) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true);

    // Empty state for someone who can attach.
    expect(within(attachmentsSection).getByText('Drop files here, or use Attach')).toBeTruthy();

    // Attach a Drive doc -> stays in Linked resources, NOT in Attachments.
    await user.click(within(attachmentsSection).getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'From Drive' }));
    await user.click(await screen.findByRole('radio', { name: /Team Onboarding Guide/ }));
    await user.click(screen.getByRole('button', { name: 'Attach file' }));
    expect(await within(linkedSection).findByRole('button', { name: /^Team Onboarding Guide/ })).toBeTruthy();
    expectAbsent(within(attachmentsSection).queryByText(/Team Onboarding Guide/));

    // Upload a file -> appears in Attachments with count 1 on heading and top shortcut button.
    await user.click(within(attachmentsSection).getByRole('button', { name: 'Attach' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Upload' }));
    fireEvent.change(await screen.findByLabelText('Choose files to upload'), {
      target: { files: [new File(['demo pdf'], 'brief.pdf', { type: 'application/pdf' })] },
    });
    expect(await within(attachmentsSection).findByRole('button', { name: 'Preview brief.pdf' }, { timeout: 10000 })).toBeTruthy();
    expectAbsent(within(linkedSection).queryByText(/brief\.pdf/));

    // Top shortcut button shows count and moves focus to the Attachments section.
    const shortcut = within(aside).getByRole('button', { name: /Attachments\s*1/ });
    let scrollBehavior: ScrollBehavior | undefined;
    const panel = attachmentsSection.parentElement!;
    panel.style.overflowY = 'auto';
    panel.scrollTo = ((arg?: ScrollToOptions | number) => {
      if (typeof arg === 'object') scrollBehavior = arg.behavior;
    }) as typeof panel.scrollTo;
    await user.click(shortcut);
    expect(document.activeElement).toBe(attachmentsSection);
    expect(scrollBehavior === 'smooth' || scrollBehavior === 'auto').toBe(true);
  }, 20000);
});
