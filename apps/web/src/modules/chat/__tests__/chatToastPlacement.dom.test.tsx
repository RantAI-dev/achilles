import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { PHONE_TOASTER_OFFSET, TOASTER_PLACEMENT, toasterPlacement } from '../../../components/layout/toasterPlacement';

afterEach(() => {
  cleanup();
});

// Toasts sit top right, level with the top bar, over its app-wide icons only. Inside the content
// panel they covered Chat's search and chips (top left) or the page header's actions (top right).
describe('toast placement', () => {
  it('the app Toaster places toasts top right, level with the top bar', async () => {
    render(<Toaster {...TOASTER_PLACEMENT} />);
    act(() => {
      toast.success('Group archived');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const region = document.querySelector('[data-sonner-toaster]');
    expect(region?.getAttribute('data-x-position')).toBe('right');
    expect(region?.getAttribute('data-y-position')).toBe('top');
  });

  // On a phone toasts stay at the top, under the floating round buttons: the tab bar, composer and
  // New chat / Compose all sit at the bottom, and a bottom toast covered them. Sonner's mobile
  // offset has no safe area, so the app stylesheet sets the top with it.
  it('on small screens toasts sit at the top, below the floating buttons and the safe area', () => {
    const css = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8');
    const phone = css.slice(css.indexOf('@media (width < 48rem)'));
    expect(phone).toContain("[data-sonner-toaster][data-y-position='top'][data-x-position]");
    expect(phone).toContain('top: calc(env(safe-area-inset-top) + 60px)');
    expect(css).not.toContain('--y: translateY(100%)');
    expect(TOASTER_PLACEMENT.position).toBe('top-right');
  });

  // The app's phone layout starts at 48rem, sonner's own mobile rules at 600 px. Between them the
  // toaster must still take the phone offset or it covers the round Search button.
  it('uses the phone offset at the app phone breakpoint, not sonner\'s 600 px', async () => {
    expect(toasterPlacement(false)).toBe(TOASTER_PLACEMENT);
    expect(toasterPlacement(true).offset).toEqual(PHONE_TOASTER_OFFSET);
    expect(PHONE_TOASTER_OFFSET.top).toBeGreaterThanOrEqual(56);
    render(<Toaster {...toasterPlacement(true)} />);
    act(() => {
      toast.success('Group archived');
    });
    await waitFor(() => expect(document.querySelector('[data-sonner-toaster]')).not.toBeNull());
    const style = (document.querySelector('[data-sonner-toaster]') as HTMLElement).style;
    expect(style.getPropertyValue('--offset-top')).toBe('60px');
    expect(style.getPropertyValue('--offset-right')).toBe('12px');
  });
});
