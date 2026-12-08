import { describe, expect, it } from 'bun:test';
import { act, render } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import type { ApiConfig } from '../../api/config';
import type { WorkspaceDataSource } from '../../data/dataSource';
import { clearPersistedWorkspace, loadPersistedWorkspace, savePersistedWorkspace } from '../../data/persistence';
import usersFixture from '../../demo/fixtures/users.json';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../AchillesContext';
import { DEFAULT_PRIMARY_TIMEZONE, DEFAULT_SECONDARY_TIMEZONE } from '../../lib/schedule';
import { useCalendarUiStore } from '../calendarUiStore';
import { resetAllStores } from '../resetRegistry';
import { initUiStore, useUiStore } from '../uiStore';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };

let latest: ReturnType<typeof useAchilles> | null = null;
function Probe() {
  latest = useAchilles();
  return null;
}

function pressShortcut(key: string, mods: { metaKey?: boolean; altKey?: boolean }) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, ...mods, bubbles: true }));
  });
}

describe('uiStore and AchillesProvider DOM integration', () => {
  it('re-derives route fields from window.location.pathname on resetAllStores and checks admin access on initUiStore', () => {
    window.history.replaceState(null, '', '/admin');
    initUiStore({ darkMode: false, canAccessAdmin: false });
    expect(useUiStore.getState().activeModule).toBe('home');

    initUiStore({ darkMode: false, canAccessAdmin: true });
    expect(useUiStore.getState().activeModule).toBe('admin');

    window.history.replaceState(null, '', '/docs/architecture');
    useUiStore.getState().setDarkMode(true);
    useUiStore.getState().setSearchOpen(true);
    resetAllStores();

    const state = useUiStore.getState();
    expect(state.darkMode).toBe(true);
    expect(state.searchOpen).toBe(false);
    expect(state.appMode).toBe('docs');
    expect(state.docsTab).toBe('architecture');
    expect(state.activeModule).toBe('home');
  });

  it('hydrates persisted darkMode in demo mode and ignores it in api mode', () => {
    clearPersistedWorkspace();
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    savePersistedWorkspace(snap, {
      currentUserId: snap.defaultUserId,
      darkMode: true,
      primaryTimezone: 'UTC',
      secondaryTimezone: 'none',
      calendarShowNonWorkingDays: false,
    });

    window.history.replaceState(null, '', '/tasks');
    const demoRender = render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Probe />
      </AchillesProvider>
    );
    expect(latest!.darkMode).toBe(true);
    demoRender.unmount();

    const apiDataSource: WorkspaceDataSource = {
      id: 'api-test-source',
      mode: 'api',
      loadInitialSnapshot: () => snap,
    };
    render(
      <AchillesProvider dataSource={apiDataSource}>
        <Probe />
      </AchillesProvider>
    );
    expect(latest!.darkMode).toBe(false);
    clearPersistedWorkspace();
  });

  it('loads persisted calendar preferences into useCalendarUiStore and saves updates from the store', async () => {
    clearPersistedWorkspace();
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    savePersistedWorkspace(snap, {
      currentUserId: snap.defaultUserId,
      darkMode: false,
      primaryTimezone: 'SGT (GMT+8)',
      secondaryTimezone: 'UTC (GMT+0)',
      calendarShowNonWorkingDays: true,
    });

    window.history.replaceState(null, '', '/calendar');
    const demoRender = render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Probe />
      </AchillesProvider>
    );

    expect(useCalendarUiStore.getState().primaryTimezone).toBe('SGT (GMT+8)');
    expect(useCalendarUiStore.getState().secondaryTimezone).toBe('UTC (GMT+0)');
    expect(useCalendarUiStore.getState().showNonWorkingDays).toBe(true);

    act(() => {
      useCalendarUiStore.getState().setPrimaryTimezone('JST (GMT+9)');
      useCalendarUiStore.getState().setSecondaryTimezone('WIB (GMT+7)');
      useCalendarUiStore.getState().setShowNonWorkingDays(false);
    });

    await new Promise((r) => setTimeout(r, 450));
    const saved = loadPersistedWorkspace();
    expect(saved?.preferences.primaryTimezone).toBe('JST (GMT+9)');
    expect(saved?.preferences.secondaryTimezone).toBe('WIB (GMT+7)');
    expect(saved?.preferences.calendarShowNonWorkingDays).toBe(false);

    act(() => useCalendarUiStore.getState().setShowNonWorkingDays(true));
    act(() => latest!.resetDemoData());
    expect(useCalendarUiStore.getState().primaryTimezone).toBe(DEFAULT_PRIMARY_TIMEZONE);
    expect(useCalendarUiStore.getState().secondaryTimezone).toBe(DEFAULT_SECONDARY_TIMEZONE);
    expect(useCalendarUiStore.getState().showNonWorkingDays).toBe(false);

    demoRender.unmount();
    clearPersistedWorkspace();
  });

  it('gates Cmd+J on copilot while keeping Alt+Left/Right active when search and copilot are hidden', () => {
    window.history.replaceState(null, '', '/tasks');
    const copilotOnly = render(
      <AccessProvider config={API_ONLY} capabilities={['copilot']} migrated={['copilot']}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <Probe />
        </AchillesProvider>
      </AccessProvider>
    );
    pressShortcut('k', { metaKey: true });
    pressShortcut('j', { metaKey: true });
    expect(latest!.searchOpen).toBe(false);
    expect(latest!.copilotOpen).toBe(true);
    copilotOnly.unmount();

    window.history.replaceState(null, '', '/tasks');
    render(
      <AccessProvider config={API_ONLY} capabilities={[]} migrated={[]}>
        <AchillesProvider dataSource={seedWorkspaceDataSource}>
          <Probe />
        </AchillesProvider>
      </AccessProvider>
    );
    act(() => {
      latest!.setActiveModule('chat');
    });
    expect(latest!.activeModule).toBe('chat');
    pressShortcut('ArrowLeft', { altKey: true });
    expect(latest!.activeModule).toBe('tasks');
    pressShortcut('ArrowRight', { altKey: true });
    expect(latest!.activeModule).toBe('chat');
  });

  it('falls back from /admin to home when switching to a non-admin persona', () => {
    window.history.replaceState(null, '', '/admin');
    render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Probe />
      </AchillesProvider>
    );
    expect(latest!.activeModule).toBe('admin');

    const nonAdmin = usersFixture.find((u) => u.orgRole !== 'owner' && u.orgRole !== 'admin')!;
    act(() => {
      latest!.switchCurrentUser(nonAdmin.id);
    });
    expect(latest!.activeModule).toBe('home');
  });
});
