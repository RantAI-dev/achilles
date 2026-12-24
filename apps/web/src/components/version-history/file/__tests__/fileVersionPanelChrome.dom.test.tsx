// What the open panel keeps while a change is on its way.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  click,
  focused,
  is,
  message,
  openPanel,
  press,
  RESTORE,
  row,
  setViewport,
  threeVersions,
} from './fileHarness';

const originalMatchMedia = window.matchMedia;
const noMotion = document.createElement('style');
noMotion.textContent = '[role="dialog"], [data-vaul-overlay] { animation-name: none !important; }';

beforeEach(() => {
  document.head.appendChild(noMotion);
  setViewport('wide');
});
afterEach(() => {
  noMotion.remove();
  window.matchMedia = originalMatchMedia;
});

describe('the Yes of a question while its answer is on the way', () => {
  it('keeps focus and sends nothing more', async () => {
    const w = await threeVersions();
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const seen = await openPanel(w.alex, w.file.id, async (req, pass) => {
      if (is(req, 'POST', RESTORE)) await gate;
      return pass();
    });
    await click(await row(1));
    await press('Restore this version');
    const confirm = screen.getByRole('button', { name: 'Restore this version' });
    confirm.focus();
    await userEvent.keyboard('{Enter}');

    // A browser drops the focus of a button that turns `disabled`, which this DOM does not.
    expect(confirm.hasAttribute('disabled')).toBe(false);
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    expect(focused() === confirm).toBe(true);
    await click(confirm);
    await userEvent.keyboard('{Enter}');
    expect(seen.requests.filter((req) => is(req, 'POST', RESTORE)).length).toBe(1);

    await act(async () => answer());
    await waitFor(() => expect(focused() === message()).toBe(true));
  });
});
