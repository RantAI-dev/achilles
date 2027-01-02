import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { ProjectScopeMenu } from '../../../../components/layout/ProjectScopeMenu';
import { clearPersistedWorkspace } from '../../../../data/persistence';
import { SEED_PROJECTS, SEED_TASKS, SEED_USERS } from '../../../../data/seedData';
import { useAchilles } from '../../../../store/AchillesContext';
import { resetAllStores } from '../../../../store/resetRegistry';
import { installBrowserHistory, type BrowserHistory } from '../../../../test/browserHistory';
import { MeetingNotesPanel } from '../../../meetings/MeetingNotesPanel';
import { FilePreviewDialog } from '../../attachments/FilePreviewDialog';
import { Providers } from '../../connectedWork/__tests__/harness';
import { WorkShell } from '../WorkShell';

type App = ReturnType<typeof useAchilles>;
let app: App;

function Probe() {
  app = useAchilles();
  return null;
}

const Q4L = SEED_PROJECTS.find((project) => project.key === 'Q4L')!;
const JORDAN = SEED_USERS[1];
const INSPECTOR_TASK = SEED_TASKS.find((task) => task.key === 'Q4L-201')!;

const ready = async () => {
  await waitFor(() => expect(app.tasks.length).toBeGreaterThan(0), { timeout: 4000 });
};

const phonePage = () => (window.history.state as { phonePage?: string } | null)?.phonePage;

let browser: BrowserHistory;

function mountShell(path: string) {
  browser = installBrowserHistory('/', path);
  return render(
    <Providers>
      <Probe />
      <div className="flex h-dvh flex-col">
        <ProjectScopeMenu />
        <WorkShell />
      </div>
    </Providers>,
  );
}

beforeEach(() => {
  demoRuntime!.fetch.reset();
  resetAllStores();
  clearPersistedWorkspace();
});

afterEach(() => {
  cleanup();
  browser.restore();
});

describe('browser Back closes only the open overlay', () => {
  it('closes Add person, Add team and Edit participation without leaving the project Teams tab', async () => {
    const startUrl = `/tasks?project=${Q4L.id}&tab=teams`;
    mountShell(startUrl);
    await ready();

    for (const [openerName, dialogTitle] of [
      ['Add person', 'Add person'],
      ['Add team', 'Add team'],
      ['Edit participation', 'Edit participation'],
    ] as const) {
      const opener =
        openerName === 'Edit participation'
          ? await screen.findByTitle('Edit participation')
          : (await screen.findAllByRole('button', { name: openerName }))[0]!;
      fireEvent.click(opener);
      await screen.findByRole('dialog', { name: dialogTitle });
      await waitFor(() => expect(Boolean(phonePage())).toBe(true));

      await browser.back();
      expect(browser.depth()).toBe(1);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: dialogTitle }) === null).toBe(true));
      expect(screen.getAllByRole('button', { name: 'Add person' }).length).toBeGreaterThan(0);
      expect(window.location.pathname + window.location.search).toBe(startUrl);
    }

    // Cancel gives the entry back too, so the next Back leaves the page.
    fireEvent.click(screen.getAllByRole('button', { name: 'Add person' })[0]!);
    const dlg = await screen.findByRole('dialog', { name: 'Add person' });
    await waitFor(() => expect(Boolean(phonePage())).toBe(true));
    fireEvent.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add person' }) === null).toBe(true));
    await waitFor(() => expect(phonePage() === undefined).toBe(true));
    await browser.settle();
    expect(browser.depth()).toBe(1);
    await browser.back();
    expect(browser.address()).toBe('/');
  }, 25000);

  it('closes the top bar project scope menu without changing the page behind', async () => {
    const startUrl = `/tasks?project=${Q4L.id}&tab=overview`;
    mountShell(startUrl);
    await ready();
    expect(await screen.findByRole('heading', { name: Q4L.name })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'All products & projects' }));
    await screen.findByLabelText('Find a product or project');
    await waitFor(() => expect(Boolean(phonePage())).toBe(true));

    await browser.back();
    expect(browser.depth()).toBe(1);
    await waitFor(() => expect(screen.queryByLabelText('Find a product or project') === null).toBe(true));
    expect(screen.getByRole('heading', { name: Q4L.name })).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe(startUrl);
  }, 20000);

  it('closes Attach, Schedule time, Edit links and Add child while keeping the inspector open', async () => {
    const startUrl = `/tasks?item=${INSPECTOR_TASK.id}`;
    mountShell(startUrl);
    await ready();
    const aside = await screen.findByRole('complementary', { name: `${INSPECTOR_TASK.key} details` });

    const cases: Array<{ opener: string; title: string; choice?: string }> = [
      { opener: 'Attach', title: `Attach to ${INSPECTOR_TASK.key}`, choice: 'From Drive' },
      { opener: 'Attach', title: `Upload files to ${INSPECTOR_TASK.key}`, choice: 'Upload' },
      { opener: 'Schedule time', title: 'Schedule time' },
      { opener: 'Edit links', title: 'Work links' },
      { opener: 'Add child', title: 'New work' },
    ];
    // Empty sections wait behind the Add row; showing one is what gives its opener.
    const reveal: Record<string, string> = { Attach: 'Add attachment', 'Edit links': 'Add product', 'Add child': 'Add child work' };
    for (const { opener, title, choice } of cases) {
      if (!within(aside).queryByRole('button', { name: opener })) fireEvent.click(within(aside).getByRole('button', { name: reveal[opener] }));
      fireEvent.click(within(aside).getByRole('button', { name: opener }));
      if (choice) fireEvent.click(await screen.findByRole('menuitem', { name: choice }));
      await screen.findByRole('dialog', { name: title });
      await waitFor(() => expect(Boolean(phonePage())).toBe(true));

      await browser.back();
      expect(browser.depth()).toBe(1);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: title }) === null).toBe(true));
      expect(screen.getByRole('complementary', { name: `${INSPECTOR_TASK.key} details` })).toBeTruthy();
      expect(window.location.pathname + window.location.search).toBe(startUrl);
    }
  }, 25000);

  it('closes meeting Create work and Link existing work on Back without leaving the notes panel', async () => {
    const startUrl = '/meetings';
    browser = installBrowserHistory('/', startUrl);
    function MeetingHost() {
      const current = useAchilles();
      app = current;
      return (
        <MeetingNotesPanel
          meetingId="mtg-back"
          meetingTitle="Back test sync"
          isIdle={false}
          notes={{
            transcript: [],
            executiveSummary: 'Summary',
            keyDecisions: [],
            projectId: Q4L.id,
            actionItems: [
              { id: 'act-back', title: 'Back action', assigneeId: JORDAN.id, dueDate: '2026-12-05' },
            ],
          }}
          isGuest={false}
          getUserById={current.getUserById}
        />
      );
    }
    render(
      <Providers>
        <MeetingHost />
      </Providers>,
    );
    await ready();

    for (const [opener, title] of [
      ['Create work', 'Create work'],
      ['Link existing work', 'Link existing work'],
    ] as const) {
      fireEvent.click(await screen.findByRole('button', { name: opener }));
      await screen.findByRole('dialog', { name: title });
      await waitFor(() => expect(Boolean(phonePage())).toBe(true));

      await browser.back();
      expect(browser.depth()).toBe(1);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: title }) === null).toBe(true));
      expect(screen.getByText('Back action')).toBeTruthy();
      expect(window.location.pathname + window.location.search).toBe(startUrl);
    }
  }, 20000);

  it('closes FilePreviewDialog on browser Back without leaving the current page', async () => {
    const startUrl = `/tasks?item=${INSPECTOR_TASK.id}`;
    browser = installBrowserHistory('/', startUrl);
    const asset = {
      id: 'asset-preview-back',
      kind: 'file' as const,
      title: 'spec.txt',
      owner: { id: JORDAN.id, displayName: JORDAN.name },
      space: null,
      spaceScope: 'my_drive' as const,
      isStarred: false,
      aiExcluded: false,
      trashedAt: null,
      purgeAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      access: { canShare: true, canRename: true, canMove: true, canDuplicate: true, role: 'owner' as const },
      fileSummary: { contentType: 'text/plain', sizeBytes: 12, currentVersionId: 'v-1', hasThumbnail: false },
      currentVersion: { id: 'v-1', filename: 'spec.txt', contentType: 'text/plain', sizeBytes: 12, versionNumber: 1, hasThumbnail: false },
    };
    function PreviewHost() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open preview
          </button>
          <FilePreviewDialog
            asset={open ? asset : null}
            onClose={() => setOpen(false)}
            onOpenInDrive={() => {}}
          />
        </>
      );
    }
    render(
      <Providers>
        <PreviewHost />
      </Providers>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open preview' }));
    await screen.findByRole('dialog', { name: 'spec.txt' });
    await waitFor(() => expect(Boolean(phonePage())).toBe(true));

    await browser.back();
    expect(browser.depth()).toBe(1);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'spec.txt' }) === null).toBe(true));
    expect(window.location.pathname + window.location.search).toBe(startUrl);
  }, 20000);
});
