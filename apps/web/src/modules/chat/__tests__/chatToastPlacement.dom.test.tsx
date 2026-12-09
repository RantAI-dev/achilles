import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { TOASTER_PLACEMENT } from '../../../components/layout/toasterPlacement';

afterEach(() => {
  cleanup();
});

// Toasts sit bottom right at every width. A top-right toast covered the page header's actions and,
// on phones, the open conversation's back button (W2-24). The app stylesheet lifts the toaster
// above the tallest composer (`--composer-height`, published by useComposerHeight and covered in
// Composer.dom.test.tsx), so a toast never covers the composer's send button (W2-21).
describe('toast placement', () => {
  it('the app Toaster places toasts bottom right', async () => {
    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('Group archived');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const region = document.querySelector('[data-sonner-toaster]');
    expect(region?.getAttribute('data-x-position')).toBe('right');
    expect(region?.getAttribute('data-y-position')).toBe('bottom');
  });

  it('the toaster is lifted above the composer', () => {
    const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');
    expect(css).toContain("[data-sonner-toaster][data-y-position='bottom'][data-x-position]");
    expect(css).toContain('bottom: calc(var(--composer-height, 0px) + 32px)');
  });
});
