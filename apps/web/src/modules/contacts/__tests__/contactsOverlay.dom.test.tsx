import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { tick } from '../../../auth/__tests__/fakeServer';
import { mountDirectory } from './directoryHarness';

const originalMatchMedia = window.matchMedia;

/** A window `px` wide: only the width queries that hold at that size match. */
function setWidth(px: number) {
  window.matchMedia = ((query: string) => {
    const max = /\(width < ([\d.]+)rem\)/.exec(query);
    return {
      matches: !!max && px < Number(max[1]) * 16,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  }) as typeof window.matchMedia;
}

beforeEach(() => setWidth(1280));
afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

const CAPS = ['contacts', 'contacts.departments', 'chat'];

describe('the list while the profile is open', () => {
  it('is out of reach where the profile overlays it (900 px) and back once it closes', async () => {
    setWidth(900);
    mountDirectory({ capabilities: CAPS });
    const row = await screen.findByRole('button', { name: /Jordan Lee/, pressed: false });
    expect(row.closest('[inert]') === null).toBe(true);
    await userEvent.click(row);
    const panel = await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    expect(row.closest('[inert]') === null).toBe(false);
    expect(panel.closest('[inert]') === null).toBe(true);
    await userEvent.click(within(panel).getByRole('button', { name: /Close/ }));
    await tick(50);
    expect(screen.queryByRole('complementary', { name: /profile$/ }) === null).toBe(true);
    expect(row.closest('[inert]') === null).toBe(true);
  }, 15000);

  it('stays reachable beside the profile on a wide window', async () => {
    mountDirectory({ capabilities: CAPS });
    const row = await screen.findByRole('button', { name: /Jordan Lee/, pressed: false });
    await userEvent.click(row);
    await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    expect(row.closest('[inert]') === null).toBe(true);
  }, 15000);
});
