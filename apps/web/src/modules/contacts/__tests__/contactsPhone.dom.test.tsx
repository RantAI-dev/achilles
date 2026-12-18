import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../lib/phone';
import { tick } from '../../../auth/__tests__/fakeServer';
import { mountDirectory } from './directoryHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
});

afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
});

describe('Contacts on a phone', () => {
  it('switches lists from the pill sheet, and opens the profile as a page with a back button', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    fireEvent.click(await screen.findByRole('button', { name: 'Show list: Everyone' }));
    const sheet = await screen.findByRole('dialog');
    // A plain click: vaul reads computed transforms on pointer release, which happy-dom lacks.
    fireEvent.click(within(sheet).getByRole('button', { name: /^Engineering/ }));
    expect(await screen.findByRole('button', { name: 'Show list: Engineering' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();

    await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }));
    expect(await screen.findByRole('complementary', { name: 'Jordan Lee profile' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(screen.queryByRole('complementary', { name: /profile$/ })).toBeNull();
  }, 15000); // Mounts the directory; the 5 s default budget is too short under load.

  it('makes the profile a page: browser back closes it, the list is inert, and focus moves in and back', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    const row = await screen.findByRole('button', { name: /Jordan Lee/, pressed: false });
    const entries = window.history.length;
    await userEvent.click(row);
    const page = await screen.findByRole('complementary', { name: 'Jordan Lee profile' });
    await tick(20);
    expect(document.activeElement).toBe(page);
    expect(row.closest('[inert]')).not.toBeNull();
    expect(window.history.length).toBe(entries + 1);

    window.history.back();
    await tick(50);
    expect(screen.queryByRole('complementary', { name: /profile$/ })).toBeNull();
    expect(row.closest('[inert]')).toBeNull();
    expect(document.activeElement).toBe(row);
  }, 15000);

  it('shows the copy-email button on a phone', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    await userEvent.click(await screen.findByRole('button', { name: /Jordan Lee/, pressed: false }));
    const copy = await screen.findByRole('button', { name: 'Copy email' });
    expect(copy.className).toContain('max-md:opacity-100');
  }, 15000);

  it('takes focus into the group sheet and lets browser back close it', async () => {
    mountDirectory({ capabilities: ['contacts', 'contacts.departments', 'chat'] });
    const pill = await screen.findByRole('button', { name: 'Show list: Everyone' });
    const entries = window.history.length;
    fireEvent.click(pill);
    const sheet = await screen.findByRole('dialog');
    await tick(50);
    // Opening the sheet pushes one history entry, so browser back has something to close.
    expect(window.history.length).toBe(entries + 1);
    expect(sheet.getAttribute('aria-modal')).toBe('true');
    expect(sheet.contains(document.activeElement)).toBe(true);

    window.history.back();
    await tick(50);
    expect(screen.queryByRole('dialog') === null).toBe(true);
  }, 15000);
});
