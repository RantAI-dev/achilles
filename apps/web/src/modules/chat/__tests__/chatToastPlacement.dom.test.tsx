import { afterEach, describe, expect, it } from 'bun:test';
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
});
