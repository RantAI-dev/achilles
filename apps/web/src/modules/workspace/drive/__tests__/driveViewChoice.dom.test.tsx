// The Drive's List/Grid choice is the person's own: it survives a reload, each user on one
// browser keeps their own, and a browser that refuses storage still works for the session.
import { afterEach, describe, expect, it } from 'bun:test';
import { expectAbsent } from '../../../../test/expectAbsent';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ALEX_ID,
  JORDAN_ID,
  PersonaSwitcher,
  mountDrive,
  switchToUser,
} from './demoDriveHarness';

const viewKey = (userId: string) => `achilles.drive.view.v1.${userId}`;

function mount() {
  return mountDrive(undefined, { extra: <PersonaSwitcher /> });
}

/** Waits until the Drive header is up, in whichever layout it opened. */
async function headerUp(): Promise<void> {
  await screen.findByRole('button', { name: 'List' });
}

const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');

describe('the Drive view choice', () => {
  it('stays on Grid after a reload (a remount), for the same person', async () => {
    const first = mount();
    await headerUp();
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(pressed('Grid')).toBe('true');

    first.unmount();
    mount();
    await headerUp();
    expect(pressed('Grid')).toBe('true');
    expectAbsent(screen.queryByRole('table'));
  });

  it('is kept per person: another person on this browser opens their own choice, and this one returns', async () => {
    mount();
    await headerUp();
    await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(pressed('Grid')).toBe('true');
    expect(window.localStorage.getItem(viewKey(ALEX_ID))).toBe('grid');

    act(() => switchToUser!(JORDAN_ID));
    await waitFor(() => expect(pressed('List')).toBe('true'));
    expect(window.localStorage.getItem(viewKey(JORDAN_ID))).toBeNull();

    act(() => switchToUser!(ALEX_ID));
    await waitFor(() => expect(pressed('Grid')).toBe('true'));
  });

  it('falls back to List when the stored value is not a view', async () => {
    window.localStorage.setItem(viewKey(ALEX_ID), 'banana');
    mount();
    await headerUp();
    expect(pressed('List')).toBe('true');
  });

  describe('when the browser refuses storage', () => {
    const real = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
    const store = window.localStorage;
    const refusing = {
      getItem: () => {
        throw new DOMException('refused', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('refused', 'QuotaExceededError');
      },
      removeItem: (k: string) => store.removeItem(k),
      clear: () => store.clear(),
    };
    afterEach(() => {
      Object.defineProperty(window, 'localStorage', real);
    });

    it('opens on List, still switches for the session, and breaks nothing', async () => {
      Object.defineProperty(window, 'localStorage', { value: refusing, configurable: true });
      const first = mount();
      await headerUp();
      expect(pressed('List')).toBe('true');

      await userEvent.click(screen.getByRole('button', { name: 'Grid' }));
      expect(pressed('Grid')).toBe('true');

      // Nothing could be saved, so a reload is back to the default — but it must open cleanly.
      first.unmount();
      mount();
      await headerUp();
      expect(pressed('List')).toBe('true');
    });
  });
});
