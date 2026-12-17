// The archive Base links (Approvals detail and its sidebar card) read the Base from the
// server: the approval's named Base by id, else the first Base the server lists. A Base
// created on the server opens; a refused read leaves the restricted state.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { ContextSidebar } from '../../../components/layout/ContextSidebar';
import { useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { ApprovalsModule } from '../ApprovalsModule';
import {
  ROADMAP_ID,
  readerSetup,
  refused,
  renderOnDemo,
  tick,
  type Intercept,
} from '../../workspace/drive/__tests__/workspaceReadersHarness';

afterEach(async () => {
  cleanup();
  window.localStorage.removeItem('achilles:workspace:v1');
  resetAllStores();
  await tick(10);
});

/** Seed snapshot with every approval's archive Base replaced (undefined clears them). */
function dataSourceWithArchive(archiveBaseId: string | undefined): WorkspaceDataSource {
  return {
    id: 'seed-archive',
    mode: 'demo',
    loadInitialSnapshot: () => {
      const snapshot = seedWorkspaceDataSource.loadInitialSnapshot();
      return {
        ...snapshot,
        approvals: snapshot.approvals.map((a) => ({ ...a, archiveBaseId })),
      };
    },
  };
}

function ActiveAssetProbe() {
  const { activeAssetId } = useAchilles();
  return <div data-testid="active-asset">{activeAssetId ?? ''}</div>;
}

const activeAsset = () => screen.getByTestId('active-asset').textContent;

describe('Approvals archive Base from the server', () => {
  it('the approval named Base created on the server opens', async () => {
    const setup = readerSetup();
    const baseId = await setup.createAsset('base', 'Server Archive Base');
    window.localStorage.removeItem('achilles:workspace:v1');
    renderOnDemo(
      setup,
      (
        <>
          <ApprovalsModule />
          <ActiveAssetProbe />
        </>
      ),
      { dataSource: dataSourceWithArchive(baseId) }
    );
    const button = await screen.findByRole('button', { name: 'Open Base Archive Record' });
    await userEvent.click(button);
    expect(activeAsset()).toBe(baseId);
  });

  it('with no named Base it opens the first Base the server lists', async () => {
    const setup = readerSetup();
    window.localStorage.removeItem('achilles:workspace:v1');
    renderOnDemo(
      setup,
      (
        <>
          <ApprovalsModule />
          <ActiveAssetProbe />
        </>
      ),
      { dataSource: dataSourceWithArchive(undefined) }
    );
    const button = await screen.findByRole('button', { name: 'Open Base Archive Record' });
    await userEvent.click(button);
    expect(activeAsset()).toBeTruthy();
    expect(activeAsset()).not.toBe('');
  });

  it('a refused archive Base shows no archive button', async () => {
    const setup: ReturnType<typeof readerSetup> = readerSetup((path) =>
      path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(404) : null
    );
    renderOnDemo(setup, <ApprovalsModule />);
    expect((await screen.findAllByText('APR-2026-041')).length).toBeGreaterThan(0);
    await waitFor(() =>
      expect(setup.recorded.some((p) => p.endsWith(`/v1/workspace/assets/${ROADMAP_ID}`))).toBe(true)
    );
    await tick(150);
    expect(screen.queryAllByRole('button', { name: 'Open Base Archive Record' })).toHaveLength(0);
  });
});

function GoApprovals() {
  const { setActiveModule, setSidebarOpen } = useAchilles();
  return (
    <button
      type="button"
      onClick={() => {
        setSidebarOpen(true);
        setActiveModule('approvals');
      }}
    >
      Go approvals
    </button>
  );
}

describe('Approvals sidebar archive Base from the server', () => {
  it('the named Base created on the server opens from the sidebar card', async () => {
    const setup = readerSetup();
    const baseId = await setup.createAsset('base', 'Sidebar Archive Base');
    window.localStorage.removeItem('achilles:workspace:v1');
    renderOnDemo(
      setup,
      (
        <>
          <GoApprovals />
          <ContextSidebar />
          <ActiveAssetProbe />
        </>
      ),
      { dataSource: dataSourceWithArchive(baseId) }
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go approvals' }));
    const link = await screen.findByRole('button', { name: 'Open Archive in Base →' });
    await userEvent.click(link);
    expect(activeAsset()).toBe(baseId);
  });

  it('refused reads keep the restricted line', async () => {
    const intercept: Intercept = (path) =>
      path.includes('/v1/workspace/assets') ? refused(404) : null;
    const setup = readerSetup(intercept);
    renderOnDemo(setup, (
      <>
        <GoApprovals />
        <ContextSidebar />
      </>
    ));
    await userEvent.click(screen.getByRole('button', { name: 'Go approvals' }));
    expect(
      await screen.findByText('Archive access is restricted.')
    ).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Open Archive in Base →' })).toHaveLength(0);
  });

  it('a refused named Base shows no archive and no fallback Base', async () => {
    const setup = readerSetup((path) =>
      path === `/v1/workspace/assets/${ROADMAP_ID}` ? refused(404) : null
    );
    renderOnDemo(setup, (
      <>
        <GoApprovals />
        <ContextSidebar />
      </>
    ));
    await userEvent.click(screen.getByRole('button', { name: 'Go approvals' }));
    expect(await screen.findByText('Archive access is restricted.')).toBeTruthy();
    await tick(200);
    expect(screen.queryAllByRole('button', { name: 'Open Archive in Base →' })).toHaveLength(0);
  });

  it('while the archive read is pending it shows a quiet placeholder', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let baseId = '';
    const setup = readerSetup(async (path, base) => {
      if (baseId && path === `/v1/workspace/assets/${baseId}`) await held;
      return base(path);
    });
    baseId = await setup.createAsset('base', 'Pending Archive Base');
    window.localStorage.removeItem('achilles:workspace:v1');
    renderOnDemo(
      setup,
      (
        <>
          <GoApprovals />
          <ContextSidebar />
        </>
      ),
      { dataSource: dataSourceWithArchive(baseId) }
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go approvals' }));
    expect(await screen.findByText('Loading archive…')).toBeTruthy();
    release();
    expect(await screen.findByRole('button', { name: 'Open Archive in Base →' })).toBeTruthy();
  });

  it('on the Calendar module the sidebar sends no Workspace asset request', async () => {
    function GoCalendar() {
      const { setActiveModule, setSidebarOpen } = useAchilles();
      return (
        <button
          type="button"
          onClick={() => {
            setSidebarOpen(true);
            setActiveModule('calendar');
          }}
        >
          Go calendar
        </button>
      );
    }
    const setup = readerSetup();
    renderOnDemo(setup, (
      <>
        <GoCalendar />
        <ContextSidebar />
      </>
    ));
    await userEvent.click(screen.getByRole('button', { name: 'Go calendar' }));
    await tick(300);
    expect(setup.recorded.filter((p) => p.includes('/v1/workspace/assets'))).toEqual([]);
  });
});
