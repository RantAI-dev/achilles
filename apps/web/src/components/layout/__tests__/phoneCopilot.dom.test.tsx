import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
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

let app: ReturnType<typeof useAchilles>;
function ExposeApp() {
  app = useAchilles();
  return null;
}

function mountShell(path: string, modules = MODULES) {
  window.history.replaceState(null, '', path);
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={modules} migrated={modules}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <ExposeApp />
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

const sheet = () => screen.findByRole('region', { name: 'Copilot' });

describe('phone Copilot and Search', () => {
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

  it('stops counting as typing when the focused field is removed, which fires no focusout in WebKit', async () => {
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

  it('opens the sheet on Home itself', async () => {
    setPhone(true);
    mountShell('/home');
    fireEvent.click(phoneCopilot()!);
    expect((await sheet()) !== null).toBe(true);
  });

  it('closes on browser back, and stays on the page', async () => {
    setPhone(true);
    mountShell('/tasks');
    fireEvent.click(phoneCopilot()!);
    await sheet();
    // happy-dom has no real history traversal: put the previous entry back and announce it.
    await act(async () => {
      window.history.replaceState(null, '', '/tasks');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(app.copilotOpen).toBe(false);
    expect(app.activeModule).toBe('tasks');
  });

  it('is out of the way in an open conversation and in compose', async () => {
    setPhone(true);
    const { unmount } = mountShell('/chat');
    expect(phoneCopilot() !== null).toBe(true);
    const conversation = (await screen.findAllByText(/David Kim/, {}, { timeout: 4000 }))[0];
    fireEvent.click(conversation);
    await waitFor(() => expect(phoneCopilot() === null).toBe(true));
    unmount();
    act(() => setActiveConversationId(null));
    mountShell('/mail');
    await waitFor(() => expect(phoneCopilot() !== null).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 }));
    await waitFor(() => expect(phoneCopilot() === null).toBe(true));
  });

  it('gives focus back to the Search tab when a search closes', async () => {
    setPhone(true);
    mountShell('/mail');
    await screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 });
    const search = screen.getByRole('button', { name: 'Search mail' });
    fireEvent.click(search);
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(search.closest('nav')!.hidden).toBe(true));
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement === search).toBe(true));
  });

  it('searches mail without access to the app-wide search', () => {
    setPhone(true);
    const modules = MODULES.filter((id) => id !== 'search');
    const { unmount } = mountShell('/mail', modules);
    expect(screen.queryByRole('button', { name: 'Search mail' }) !== null).toBe(true);
    unmount();
    mountShell('/tasks', modules);
    expect(screen.queryByRole('button', { name: 'Search' }) !== null).toBe(false);
  });

  it('moves focus into the sheet', async () => {
    setPhone(true);
    mountShell('/tasks');
    const button = phoneCopilot()!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    const panel = await sheet();
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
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
