import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { isTextEntry, usePhoneComposing } from '../phone/usePhoneComposing';
import { setActiveConversationId } from '../../../modules/chat/state/chatNav';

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

/** The phone's Copilot button, at the top right of the title bar. */
const phoneCopilot = () => screen.queryByRole('button', { name: 'Open Copilot' });

afterEach(() => {
  act(() => setActiveConversationId(null));
  window.matchMedia = originalMatchMedia;
});

/** Renders a field the test can remove while it has focus, next to the hook's answer. */
function ComposingProbe({ field }: { field: boolean }) {
  const composing = usePhoneComposing();
  return (
    <>
      {field && <input aria-label="Reply" />}
      <output aria-label="composing">{String(composing)}</output>
    </>
  );
}

describe('phone Copilot button', () => {
  it('sits at the top right on every app page on a phone, Home included', () => {
    setPhone(true);
    const { unmount } = mountShell('/home');
    expect(phoneCopilot()).not.toBeNull();
    unmount();
    mountShell('/tasks');
    expect(phoneCopilot()).not.toBeNull();
  });

  it('is not there above the phone width', () => {
    setPhone(false);
    mountShell('/tasks');
    expect(phoneCopilot()).toBeNull();
  });

  it('comes back when the focused field is removed, which fires no focusout in WebKit', async () => {
    const wrap = (field: boolean) => (
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <ComposingProbe field={field} />
      </AchillesProvider>
    );
    const { rerender } = render(wrap(true));
    act(() => screen.getByRole('textbox', { name: 'Reply' }).focus());
    await waitFor(() => expect(screen.getByRole('status', { name: 'composing' }).textContent).toBe('true'));
    rerender(wrap(false));
    await waitFor(() => expect(screen.getByRole('status', { name: 'composing' }).textContent).toBe('false'));
  });

  it('opens the Copilot sheet and moves focus into it', async () => {
    setPhone(true);
    mountShell('/tasks');
    const button = phoneCopilot()!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    const sheet = await screen.findByRole('region', { name: 'Copilot' });
    await waitFor(() => expect(sheet.contains(document.activeElement)).toBe(true));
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
