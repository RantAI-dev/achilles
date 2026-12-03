import { describe, expect, it } from 'bun:test';
import { registerStoreReset, resetAllStores } from '../resetRegistry';
import { initUiStore, useUiStore } from '../uiStore';

describe('uiStore', () => {
  it('supports value and updater forms on every setter', () => {
    resetAllStores();
    const s = useUiStore.getState();

    s.setDarkMode(false);
    s.setDarkMode((prev) => !prev);
    s.setAppMode((prev) => (prev === 'prototype' ? 'docs' : 'prototype'));
    s.setDocsTab((prev) => (prev === 'requirements' ? 'architecture' : 'requirements'));
    s.setDocsScrollQuery('heading');
    s.setDocsScrollQuery((prev) => `${prev}-2`);
    s.setActiveModule((prev) => (prev === 'home' ? 'chat' : 'home'));
    s.setNavExpanded((prev) => !prev);
    s.setSidebarOpen((prev) => !prev);
    s.setCopilotOpen((prev) => !prev);

    const after = useUiStore.getState();
    expect(after.darkMode).toBe(true);
    expect(after.appMode).toBe('docs');
    expect(after.docsTab).toBe('architecture');
    expect(after.docsScrollQuery).toBe('heading-2');
    expect(after.activeModule).toBe('chat');
    expect(after.navExpanded).toBe(false);
    expect(after.sidebarOpen).toBe(false);
    expect(after.copilotOpen).toBe(true);

    s.setDarkMode(false);
    resetAllStores();
  });

  it('initUiStore resets transient flags and sets darkMode', () => {
    const s = useUiStore.getState();
    s.setSearchOpen(true);
    s.setCopilotOpen(true);
    s.setNavExpanded(false);
    s.setSidebarOpen(false);
    s.setDocsScrollQuery('old');

    initUiStore({ darkMode: true, canAccessAdmin: false });

    const after = useUiStore.getState();
    expect(after.darkMode).toBe(true);
    expect(after.searchOpen).toBe(false);
    expect(after.copilotOpen).toBe(false);
    expect(after.navExpanded).toBe(true);
    expect(after.sidebarOpen).toBe(true);
    expect(after.docsScrollQuery).toBeNull();

    s.setDarkMode(false);
    resetAllStores();
  });

  it('deduplicates identical reset callbacks and tolerates repeated unregister', () => {
    let count = 0;
    const fn = () => {
      count += 1;
    };
    const off1 = registerStoreReset(fn);
    const off2 = registerStoreReset(fn);
    resetAllStores();
    expect(count).toBe(1);
    off1();
    off2();
    off2();
    resetAllStores();
    expect(count).toBe(1);
  });
});
