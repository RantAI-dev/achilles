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

  // W2-24: under 600px a top toast covers the open conversation's header, so the app stylesheet
  // flips top-positioned toasts to the bottom, above the composer. The offset tracks the
  // composer's live height (`--composer-height`, published by useComposerHeight and covered in
  // Composer.dom.test.tsx), plus a 16px gap; pages without a composer get 16px.
  it('on small screens toasts sit at the bottom, above the composer', async () => {
    const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');
    expect(css).toContain('@media (max-width: 600px)');
    expect(css).toContain("[data-y-position='top'][data-x-position]");
    expect(css).toContain(
      "[data-sonner-toaster] [data-sonner-toast][data-y-position='top']"
    );
    expect(css).toContain('calc(var(--composer-height, 0px) + 16px)');
    expect(css).toContain('--lift-amount: calc(var(--lift) * var(--gap))');
    expect(css).toContain('--y: translateY(100%)');

    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('This conversation isn’t available.');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull();
  });

  // A toast spans the screen at the bottom, where New chat and Compose float: it moves up while one is on the page.
  it('on small screens a toast clears the floating New chat and Compose buttons', () => {
    const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');
    expect(css).toContain('body:has([data-phone-tabbar]):has([data-phone-fab]) [data-sonner-toaster]');
    for (const file of ['../ChatSidebarSection.tsx', '../../mail/MailModule.tsx']) {
      expect(readFileSync(new URL(file, import.meta.url), 'utf8')).toContain('data-phone-fab=""');
    }
  });
});
