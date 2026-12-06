import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import {
  MOBILE_TOAST_COMPOSER_CLEARANCE,
  TOASTER_PLACEMENT,
} from '../../../components/layout/toasterPlacement';

afterEach(() => {
  cleanup();
});

// W2-21 item 14: toasts sit top right, below the top bar, so they never cover the composer.
describe('W2-21 item 14: toast placement', () => {
  it('the app Toaster places toasts top right, clear of the bottom composer', async () => {
    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('Group archived');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const region = document.querySelector('[data-sonner-toaster]');
    expect(region?.getAttribute('data-x-position')).toBe('right');
    expect(region?.getAttribute('data-y-position')).toBe('top');
    expect(TOASTER_PLACEMENT.offset).toBeGreaterThanOrEqual(56);
  });

  // W2-24: under 600px sonner would put a top toast over the open conversation's header, so the
  // app stylesheet flips top-positioned toasts to the bottom, above the composer. The composer is
  // 138px tall (measured in the demo browser at 390x844 and 390x664), so the bottom offset must
  // clear it plus a 16px gap.
  it('on small screens toasts sit at the bottom, above the composer', async () => {
    expect(MOBILE_TOAST_COMPOSER_CLEARANCE).toBeGreaterThanOrEqual(138 + 16);
    const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');
    expect(css).toContain('@media (max-width: 600px)');
    expect(css).toContain("[data-y-position='top'][data-x-position]");
    expect(css).toContain('bottom: var(--mobile-offset-bottom)');
    expect(css).toContain(
      "[data-sonner-toaster] [data-sonner-toast][data-y-position='top']"
    );

    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('This conversation isn’t available.');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const region = document.querySelector('[data-sonner-toaster]') as HTMLElement;
    expect(region.style.getPropertyValue('--mobile-offset-bottom')).toBe(
      `${MOBILE_TOAST_COMPOSER_CLEARANCE}px`
    );
  });
});
