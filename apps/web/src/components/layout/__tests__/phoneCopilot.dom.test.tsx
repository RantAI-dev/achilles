import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { isTextEntry } from '../phone/usePhoneComposing';

const originalMatchMedia = window.matchMedia;
const MODULES = ['home', 'calendar', 'chat', 'mail', 'tasks', 'copilot', 'search'];

function setPhone(phone: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query === PHONE_QUERY ? phone : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList);
}

function mountShell(path: string) {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={MODULES} migrated={MODULES}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <AchillesShell />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

/** The floating button; the top bar's own Copilot button is hidden by CSS below `md`. */
const floatingCopilot = () =>
  screen.queryAllByRole('button', { name: 'Copilot' }).find((b) => b.className.includes('absolute')) ?? null;

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

describe('phone Copilot button', () => {
  it('floats on every app page on a phone, Home included', () => {
    setPhone(true);
    const { unmount } = mountShell('/home');
    expect(floatingCopilot()).not.toBeNull();
    unmount();
    mountShell('/tasks');
    expect(floatingCopilot()).not.toBeNull();
  });

  it('is not there above the phone width', () => {
    setPhone(false);
    mountShell('/tasks');
    expect(floatingCopilot()).toBeNull();
  });

  it('steps aside while a text field has focus, so it never covers a composer', async () => {
    setPhone(true);
    mountShell('/chat');
    expect(floatingCopilot()).not.toBeNull();
    const search = screen.getByPlaceholderText(/Search conversations/);
    act(() => search.focus());
    await waitFor(() => expect(floatingCopilot()).toBeNull());
    act(() => search.blur());
    fireEvent.focusOut(search);
    await waitFor(() => expect(floatingCopilot()).not.toBeNull());
  });

  it('counts text fields and editors as keyboard entry, not checkboxes or buttons', () => {
    document.body.innerHTML = `
      <input id="t" /><input id="s" type="search" /><input id="c" type="checkbox" />
      <textarea id="a"></textarea><textarea id="ro" readonly></textarea><button id="b">x</button>`;
    const el = (id: string) => document.getElementById(id);
    expect(isTextEntry(el('t'))).toBe(true);
    expect(isTextEntry(el('s'))).toBe(true);
    expect(isTextEntry(el('a'))).toBe(true);
    expect(isTextEntry(el('c'))).toBe(false);
    expect(isTextEntry(el('ro'))).toBe(false);
    expect(isTextEntry(el('b'))).toBe(false);
  });
});
