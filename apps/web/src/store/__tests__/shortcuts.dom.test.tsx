import { describe, expect, it } from 'bun:test';
import { act, render } from '@testing-library/react';
import { AccessProvider } from '../../api/AccessProvider';
import type { ApiConfig } from '../../api/config';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../AchillesContext';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };
const DEMO: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'demo', hybrid: false };

let latest: ReturnType<typeof useAchilles> | null = null;
function Probe() {
  latest = useAchilles();
  return null;
}

function mount(config: Pick<ApiConfig, 'mode' | 'hybrid'>, capabilities: string[] = [], migrated: string[] = []) {
  window.history.replaceState(null, '', '/tasks');
  return render(
    <AccessProvider config={config} capabilities={capabilities} migrated={migrated}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <Probe />
      </AchillesProvider>
    </AccessProvider>
  );
}

function press(key: string) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true }));
  });
}

describe('keyboard shortcuts', () => {
  it('opens search on Cmd+K and toggles the copilot on Cmd+J in the demo', () => {
    mount(DEMO);
    expect(latest!.searchOpen).toBe(false);
    press('k');
    expect(latest!.searchOpen).toBe(true);
    expect(latest!.copilotOpen).toBe(false);
    press('j');
    expect(latest!.copilotOpen).toBe(true);
  });

  it('ignores Cmd+K and Cmd+J when search and the copilot are hidden', () => {
    mount(API_ONLY);
    press('k');
    press('j');
    expect(latest!.searchOpen).toBe(false);
    expect(latest!.copilotOpen).toBe(false);
  });

  it('honours each feature on its own', () => {
    mount(API_ONLY, ['search'], ['search']);
    press('k');
    press('j');
    expect(latest!.searchOpen).toBe(true);
    expect(latest!.copilotOpen).toBe(false);
  });

  it('starts every provider with the shell closed, whatever an earlier one left open', () => {
    const first = mount(DEMO);
    press('k');
    expect(latest!.searchOpen).toBe(true);
    first.unmount();
    mount(DEMO);
    expect(latest!.searchOpen).toBe(false);
    expect(latest!.activeModule).toBe('tasks');
  });
});
