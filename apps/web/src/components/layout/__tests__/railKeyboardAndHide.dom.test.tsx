import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../test/expectAbsent';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { moduleAfterHiding, moveShownApp } from '../railPrefs';

const FEATURES = ['tasks', 'contacts', 'chat', 'mail'];
const WITH_HOME = ['home', ...FEATURES];

function mountShell(path: string, features = FEATURES) {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={features} migrated={features}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <AchillesShell />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

const railNav = () => screen.getByRole('navigation', { name: 'Primary navigation' });
/** The saved rail order, read from the rail's own key; demo mode also saves a workspace snapshot. */
const savedRailOrder = (): string[] | null => {
  const key = Object.keys(window.localStorage).find((k) => k.startsWith('achilles.rail.v1.'));
  if (!key) return null;
  return (JSON.parse(window.localStorage.getItem(key)!) as { order: string[] }).order;
};
const litItem = () =>
  within(railNav())
    .getAllByRole('button')
    .filter((b) => b.getAttribute('aria-current') === 'page');
const railOrder = () =>
  within(railNav())
    .getAllByRole('button')
    .map((b) => b.getAttribute('data-rail-app'))
    .filter((id): id is string => id !== null);

beforeEach(() => window.localStorage.clear());
afterEach(() => cleanup());

describe('rail pure helpers', () => {
  it('moves one place and stops at the ends', () => {
    expect(moveShownApp(['a', 'b', 'c'] as never, 'b' as never, -1)).toEqual(['b', 'a', 'c'] as never);
    expect(moveShownApp(['a', 'b', 'c'] as never, 'a' as never, -1)).toBeNull();
    expect(moveShownApp(['a', 'b', 'c'] as never, 'c' as never, 1)).toBeNull();
  });

  it('prefers Home, then a shown app, after hiding the open one', () => {
    expect(moduleAfterHiding('tasks', ['home', 'tasks', 'chat'], ['tasks', 'chat'])).toBe('home');
    expect(moduleAfterHiding('tasks', ['tasks', 'chat', 'mail'], ['mail', 'chat'])).toBe('mail');
    expect(moduleAfterHiding('tasks', ['tasks'], ['tasks'])).toBeNull();
  });
});

describe('hiding the open app from the Apps menu', () => {
  it('leaves the app for Home', async () => {
    mountShell('/tasks', WITH_HOME);
    const rail = railNav();
    await waitFor(() => expect(within(rail).getByRole('button', { name: 'Tasks' }).getAttribute('aria-current')).toBe('page'));
    await userEvent.click(within(rail).getByRole('button', { name: 'Apps' }));
    await userEvent.click(await screen.findByRole('switch', { name: 'Show Tasks in the rail' }));
    await waitFor(() => expectAbsent(within(rail).queryByRole('button', { name: 'Tasks' })));
    await waitFor(() => expect(litItem().map((b) => b.getAttribute('data-rail-app'))).toEqual(['home']));
  });

  it('goes to the first shown app when Home is not available', async () => {
    mountShell('/tasks', FEATURES);
    const rail = railNav();
    await waitFor(() => expect(within(rail).getByRole('button', { name: 'Tasks' }).getAttribute('aria-current')).toBe('page'));
    expectAbsent(within(rail).queryByRole('button', { name: 'Home' }));
    const expected = railOrder().filter((id) => id !== 'tasks' && id !== 'admin')[0];
    await userEvent.click(within(rail).getByRole('button', { name: 'Apps' }));
    await userEvent.click(await screen.findByRole('switch', { name: 'Show Tasks in the rail' }));
    await waitFor(() => expect(litItem().map((b) => b.getAttribute('data-rail-app'))).toEqual([expected]));
  });
});

describe('keyboard reorder', () => {
  it('Alt+ArrowDown moves the icon, keeps focus, announces and persists', async () => {
    mountShell('/tasks');
    const rail = railNav();
    await waitFor(() => expect(railOrder().length).toBeGreaterThan(2));
    const before = railOrder();
    const apps = before.filter((id) => id !== 'home' && id !== 'admin');
    const first = apps[0];
    within(rail).getByRole('button', { name: new RegExp(`^${first}`, 'i') });
    const btn = rail.querySelector<HTMLElement>(`[data-rail-app="${first}"]`)!;
    btn.focus();
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await waitFor(() => expect(railOrder().indexOf(first)).toBe(before.indexOf(first) + 1));
    expect(document.activeElement?.getAttribute('data-rail-app')).toBe(first);
    expect(screen.getByRole('status').textContent).toMatch(new RegExp(`moved to position 2 of ${apps.length}`));
    await waitFor(() => expect(savedRailOrder()?.indexOf(first)).toBe(apps.indexOf(first) + 1));
    // Already first: Alt+ArrowUp from the top app does nothing.
    const top = railOrder().filter((id) => id !== 'home' && id !== 'admin')[0];
    rail.querySelector<HTMLElement>(`[data-rail-app="${top}"]`)!.focus();
    const snapshot = railOrder();
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(railOrder()).toEqual(snapshot);
  });

  it('keeps Home and Admin in place, and ignores Ctrl+Alt', async () => {
    mountShell('/tasks', WITH_HOME);
    const rail = railNav();
    await waitFor(() => expect(railOrder().length).toBeGreaterThan(2));
    const snapshot = railOrder();
    for (const fixed of ['home', 'admin']) {
      const btn = rail.querySelector<HTMLElement>(`[data-rail-app="${fixed}"]`);
      if (!btn) continue;
      btn.focus();
      await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
      await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    }
    const first = snapshot.filter((id) => id !== 'home' && id !== 'admin')[0];
    rail.querySelector<HTMLElement>(`[data-rail-app="${first}"]`)!.focus();
    await userEvent.keyboard('{Control>}{Alt>}{ArrowDown}{/Alt}{/Control}');
    expect(railOrder()).toEqual(snapshot);
    expect(savedRailOrder()).toBeNull();
  });
});
