import { describe, expect, it } from 'bun:test';
import { act, render } from '@testing-library/react';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import usersFixture from '../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../AchillesContext';
import { registerStoreReset } from '../resetRegistry';

let latest: ReturnType<typeof useAchilles> | null = null;
function Probe() {
  latest = useAchilles();
  return null;
}

function mount() {
  window.history.replaceState(null, '', '/tasks');
  render(
    <AchillesProvider dataSource={seedWorkspaceDataSource}>
      <Probe />
    </AchillesProvider>
  );
}

function dirtyShell() {
  act(() => {
    if (!latest!.darkMode) latest!.toggleDarkMode();
    latest!.setCopilotOpen(true);
    latest!.setSearchOpen(true);
  });
}

describe('persona switch and demo reset clear every store', () => {
  for (const [name, run] of [
    ['switchCurrentUser', () => latest!.switchCurrentUser(usersFixture[1].id)],
    ['resetDemoData', () => latest!.resetDemoData()],
  ] as const) {
    it(`${name} calls every registered reset and closes the shell, keeping the theme`, () => {
      mount();
      let resets = 0;
      const off = registerStoreReset(() => resets++);
      dirtyShell();
      act(() => run());
      off();
      expect(resets).toBe(1);
      expect(latest!.copilotOpen).toBe(false);
      expect(latest!.searchOpen).toBe(false);
      expect(latest!.darkMode).toBe(true);
    });
  }
});
