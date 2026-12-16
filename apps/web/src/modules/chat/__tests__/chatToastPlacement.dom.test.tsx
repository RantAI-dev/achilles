import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { TOASTER_PLACEMENT } from '../../../components/layout/toasterPlacement';

afterEach(() => {
  cleanup();
});

// Toasts sit top left, inside the content panel. Top right covered the page header's actions
// (Home's "Do not disturb" and "New"), and bottom right floated above the composer.
describe('toast placement', () => {
  it('the app Toaster places toasts top left', async () => {
    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('Group archived');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const region = document.querySelector('[data-sonner-toaster]');
    expect(region?.getAttribute('data-x-position')).toBe('left');
    expect(region?.getAttribute('data-y-position')).toBe('top');
  });

  // On a phone toasts stay at the top, under the floating round buttons: the tab bar, composer and
  // New chat / Compose all sit at the bottom, and a bottom toast covered them. Sonner's mobile
  // offset has no safe area, so the app stylesheet sets the top with it.
  it('on small screens toasts sit at the top, below the floating buttons and the safe area', () => {
    const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');
    const phone = css.slice(css.indexOf('@media (max-width: 600px)'));
    expect(phone).toContain("[data-sonner-toaster][data-y-position='top'][data-x-position]");
    expect(phone).toContain('top: calc(env(safe-area-inset-top) + 60px)');
    expect(css).not.toContain('--y: translateY(100%)');
    expect(TOASTER_PLACEMENT.position).toBe('top-left');
  });
});
