import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PHONE_QUERY } from '../../../lib/phone';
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
});
