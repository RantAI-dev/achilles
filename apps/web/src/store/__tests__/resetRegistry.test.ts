import { describe, expect, it } from 'bun:test';
import { registerStoreReset, resetAllStores } from '../resetRegistry';
import { useUiStore } from '../uiStore';

describe('resetAllStores', () => {
  it('returns the shell to its defaults but keeps the theme', () => {
    const s = useUiStore.getState();
    s.setDarkMode(true);
    s.setCopilotOpen(true);
    s.setSearchOpen(true);
    s.setNavExpanded(false);
    s.setSidebarOpen(false);
    s.setActiveModule('tasks');
    s.setDocsScrollQuery('needle');

    resetAllStores();

    const after = useUiStore.getState();
    expect(after.darkMode).toBe(true);
    expect(after.copilotOpen).toBe(false);
    expect(after.searchOpen).toBe(false);
    expect(after.navExpanded).toBe(true);
    expect(after.sidebarOpen).toBe(true);
    expect(after.docsScrollQuery).toBeNull();
    // No window in a plain test, so the route is re-read from '/'.
    expect(after.appMode).toBe('prototype');
    expect(after.activeModule).toBe('home');
    expect(after.docsTab).toBe('requirements');
  });

  it('accepts updater functions like React state setters', () => {
    const s = useUiStore.getState();
    s.setSearchOpen(false);
    s.setSearchOpen((prev) => !prev);
    expect(useUiStore.getState().searchOpen).toBe(true);
    resetAllStores();
  });

  it('calls every registered reset once per call, and stops after unregistering', () => {
    let a = 0;
    let b = 0;
    const offA = registerStoreReset(() => a++);
    const offB = registerStoreReset(() => b++);
    resetAllStores();
    expect([a, b]).toEqual([1, 1]);
    offA();
    resetAllStores();
    expect([a, b]).toEqual([1, 2]);
    offB();
  });
});
