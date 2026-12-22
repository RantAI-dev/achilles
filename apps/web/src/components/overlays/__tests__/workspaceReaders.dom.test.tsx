// Overlay workspace readers: Copilot's quick prompts name the first sheet/doc the server
// lists (only while the drawer is open on Workspace), and the agent/project dialogs list
// Spaces from the server (only while open).
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { workspaceKeys } from '../../../api/queries/workspaceKeys';
import { useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { AgentDialog } from '../AgentDialog';
import { CopilotDrawer } from '../CopilotDrawer';
import { ProjectDialog } from '../ProjectDialog';
import {
  ALEX_ID,
  readerSetup,
  refused,
  renderOnDemo,
  tick,
  workspaceCalls,
} from '../../../modules/workspace/drive/__tests__/workspaceReadersHarness';

afterEach(async () => {
  cleanup();
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(10);
});

function OpenCopilot() {
  const { setActiveModule, setCopilotOpen, startNewCopilotSession } = useAchilles();
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setActiveModule('workspace');
          setCopilotOpen(true);
          startNewCopilotSession();
        }}
      >
        Open copilot
      </button>
      <CopilotDrawer />
    </>
  );
}

const sheetRow = (id: string) => ({
  id,
  kind: 'sheet',
  title: 'Server Sheet Z',
  owner: { id: ALEX_ID, displayName: 'Alex Morgan' },
  space: null,
  aiExcluded: false,
  spaceScope: 'my_drive',
  access: { canDuplicate: true, canMove: true, canRename: true, canShare: true, role: 'editor' },
  isStarred: false,
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2999-01-01T00:00:00.000Z',
});

describe('Copilot quick prompts from the server', () => {
  it('names the sheet the server lists first', async () => {
    let sheetId = '';
    const setup = readerSetup((path) =>
      path.includes('/v1/workspace/assets') && path.includes('kind=')
        ? Response.json({ data: [sheetRow(sheetId)], nextCursor: null })
        : null
    );
    sheetId = await setup.createAsset('sheet', 'Server Sheet Z');
    renderOnDemo(setup, <OpenCopilot />);
    await userEvent.click(screen.getByRole('button', { name: 'Open copilot' }));
    expect(await screen.findByText('Explain Server Sheet Z formula')).toBeTruthy();
    expect(workspaceCalls(setup.recorded).length).toBeGreaterThan(0);
  });

  it('with no server sheet or doc the prompts fall back to the generic ones', async () => {
    const setup = readerSetup((path) => {
      if (path.includes('/v1/workspace/assets')) return Response.json({ data: [], nextCursor: null });
      if (path.includes('/v1/workspace/spaces')) return Response.json({ data: [], nextCursor: null });
      return null;
    });
    renderOnDemo(setup, <OpenCopilot />);
    await userEvent.click(screen.getByRole('button', { name: 'Open copilot' }));
    expect(await screen.findByText('Summarize my top workspace updates')).toBeTruthy();
    expect(screen.queryAllByText(/formula$/)).toHaveLength(0);
  });

  it('a closed drawer sends no Workspace request', async () => {
    const setup = readerSetup();
    renderOnDemo(setup, <OpenCopilot />);
    await tick(250);
    expect(workspaceCalls(setup.recorded)).toEqual([]);
  });
});

function OpenDialogs() {
  const { setAgentDialogOpen, openCreateProjectDialog } = useAchilles();
  return (
    <>
      <button type="button" onClick={() => setAgentDialogOpen(true)}>
        Open agent dialog
      </button>
      <button type="button" onClick={() => openCreateProjectDialog()}>
        Open project dialog
      </button>
      <AgentDialog />
      <ProjectDialog />
    </>
  );
}

describe('dialog Spaces from the server', () => {
  it('agent dialog: a Space created on the server is a knowledge choice', async () => {
    const setup = readerSetup();
    await setup.createSpace({ name: 'Server Only Space', visibility: 'company', description: 'Made on server' });
    renderOnDemo(setup, <OpenDialogs />);
    await userEvent.click(screen.getByRole('button', { name: 'Open agent dialog' }));
    expect(await screen.findByText('Server Only Space')).toBeTruthy();
  });

  it('agent dialog: refused Spaces list is empty, the dialog still renders', async () => {
    const setup = readerSetup((path) =>
      path.includes('/v1/workspace/spaces') ? refused(404) : null
    );
    await setup.createSpace({ name: 'Server Only Space', visibility: 'company', description: 'Made on server' });
    renderOnDemo(setup, <OpenDialogs />);
    await userEvent.click(screen.getByRole('button', { name: 'Open agent dialog' }));
    expect(await screen.findByText('Knowledge Spaces')).toBeTruthy();
    await tick(150);
    expect(screen.queryAllByText('Server Only Space')).toHaveLength(0);
  });

  it('agent dialog closed sends no Spaces request', async () => {
    const setup = readerSetup();
    renderOnDemo(setup, <OpenDialogs />);
    await tick(250);
    expect(setup.recorded.filter((p) => p.includes('/v1/workspace/spaces'))).toEqual([]);
  });

  it('project dialog: a Space created on the server is a Default Space choice', async () => {
    const setup = readerSetup();
    await setup.createSpace({ name: 'Server Only Space', visibility: 'company', description: 'Made on server' });
    renderOnDemo(setup, <OpenDialogs />);
    await userEvent.click(screen.getByRole('button', { name: 'Open project dialog' }));
    await userEvent.click(await screen.findByLabelText('Default Space'));
    expect(await screen.findByText('Server Only Space')).toBeTruthy();
  });

  it('project dialog: refused Spaces leave only None (My Drive)', async () => {
    const setup = readerSetup((path) =>
      path.includes('/v1/workspace/spaces') ? refused(404) : null
    );
    await setup.createSpace({ name: 'Server Only Space', visibility: 'company', description: 'Made on server' });
    renderOnDemo(setup, <OpenDialogs />);
    await userEvent.click(screen.getByRole('button', { name: 'Open project dialog' }));
    await userEvent.click(await screen.findByLabelText('Default Space'));
    expect((await screen.findAllByText('None (My Drive)')).length).toBeGreaterThan(0);
    await tick(150);
    expect(screen.queryAllByText('Server Only Space')).toHaveLength(0);
  });
});

function RefetchSpaces({
  client,
  capture,
}: {
  client: QueryClient;
  capture: (fn: () => void) => void;
}) {
  const epoch = useSessionEpoch();
  capture(() => void client.invalidateQueries({ queryKey: workspaceKeys.spaces(epoch) }));
  return null;
}

describe('dialog forms survive Spaces landing late', () => {
  it('agent dialog: a late Spaces list does not wipe the typed name', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setup = readerSetup(async (path, base) => {
      if (path.includes('/v1/workspace/spaces')) await held;
      return base(path);
    });
    await setup.createSpace({ name: 'Late Space', visibility: 'company', description: 'Made on server' });
    renderOnDemo(setup, <OpenDialogs />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open agent dialog' }));
    const input = await screen.findByPlaceholderText('e.g., Release Notes Helper');
    await user.type(input, 'Half Typed');
    release();
    expect(await screen.findByText('Late Space')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('Half Typed');
    // Untouched choice: the late list fills the preselection (one grid button active).
    const lateButton = screen.getByText('Late Space').closest('button');
    const grid = lateButton?.parentElement;
    expect(
      [...(grid?.querySelectorAll('button') ?? [])].some((b) => b.className.includes('bg-muted/60'))
    ).toBe(true);
  });

  it('project dialog: a late Spaces list fills the untouched default and keeps the name', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setup = readerSetup(async (path, base) => {
      if (path.includes('/v1/workspace/spaces')) await held;
      return base(path);
    });
    await setup.createSpace({ name: 'Late Space', visibility: 'company', description: 'Made on server' });
    renderOnDemo(setup, <OpenDialogs />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open project dialog' }));
    const input = await screen.findByPlaceholderText('e.g., Q4 Launch');
    await user.type(input, 'Half Typed Project');
    release();
    // Default filled from the landed list (first listed Space, not None).
    await waitFor(() =>
      expect(screen.getByLabelText('Default Space').textContent).not.toContain('None (My Drive)')
    );
    expect((input as HTMLInputElement).value).toBe('Half Typed Project');
  });

  it('project dialog: a refetch with a new Space keeps the name and the chosen default', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let refetchSpaces: () => void = () => {};
    const setup = readerSetup();
    await setup.createSpace({ name: 'First Space', visibility: 'company', description: 'Made on server' });
    window.localStorage.removeItem('achilles:workspace:v1');
    renderOnDemo(
      setup,
      (
        <>
          <OpenDialogs />
          <RefetchSpaces client={client} capture={(fn) => { refetchSpaces = fn; }} />
        </>
      ),
      { client }
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open project dialog' }));
    const input = await screen.findByPlaceholderText('e.g., Q4 Launch');
    await user.type(input, 'Half Typed Project');
    await user.click(await screen.findByLabelText('Default Space'));
    await user.click(await screen.findByText('First Space'));
    await waitFor(() =>
      expect(screen.getByLabelText('Default Space').textContent).toContain('First Space')
    );
    await setup.createSpace({ name: 'Newest Space', visibility: 'company', description: 'Made on server' });
    const before = setup.recorded.filter((p) => p.includes('/v1/workspace/spaces')).length;
    refetchSpaces();
    await waitFor(() =>
      expect(setup.recorded.filter((p) => p.includes('/v1/workspace/spaces')).length).toBeGreaterThan(before)
    );
    await tick(200);
    expect((input as HTMLInputElement).value).toBe('Half Typed Project');
    expect(screen.getByLabelText('Default Space').textContent).toContain('First Space');
  });

  it('copilot open on Calendar sends no Workspace request', async () => {
    const setup = readerSetup();
    function OpenOnCalendar() {
      const { setActiveModule, setCopilotOpen } = useAchilles();
      return (
        <>
          <button
            type="button"
            onClick={() => {
              setActiveModule('calendar');
              setCopilotOpen(true);
            }}
          >
            Open copilot on calendar
          </button>
          <CopilotDrawer />
        </>
      );
    }
    renderOnDemo(setup, <OpenOnCalendar />);
    await userEvent.click(screen.getByRole('button', { name: 'Open copilot on calendar' }));
    await tick(300);
    expect(workspaceCalls(setup.recorded)).toEqual([]);
  });
});
