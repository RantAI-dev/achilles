import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { TOASTER_PLACEMENT } from '../../../components/layout/toasterPlacement';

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

  // W2-24: sonner swaps to a separate mobile offset (16px by default) under 600px, so without an
  // explicit mobileOffset a toast lands on top of the 56px top bar on a 390px phone.
  it('on small screens the toast still clears the top bar', async () => {
    expect(TOASTER_PLACEMENT.mobileOffset).toBeDefined();
    expect(TOASTER_PLACEMENT.mobileOffset.top).toBeGreaterThanOrEqual(56);
    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('This conversation isn’t available.');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const region = document.querySelector('[data-sonner-toaster]') as HTMLElement;
    expect(region.style.getPropertyValue('--mobile-offset-top')).toBe(
      `${TOASTER_PLACEMENT.mobileOffset.top}px`
    );
    expect(region.style.getPropertyValue('--mobile-offset-right')).toBe(
      `${TOASTER_PLACEMENT.mobileOffset.right}px`
    );
  });
});
