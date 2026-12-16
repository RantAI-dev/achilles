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
const MODULES = ['home', 'calendar', 'chat', 'mail', 'tasks', 'agents', 'copilot', 'search'];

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

/** The Copilot card on top of the Agents page, its entry on a phone besides Home's composer. */
const CARD = { name: /Ask about your work/ };
const phoneCopilot = () => screen.queryByRole('button', CARD);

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
  it('is on the Agents page on a phone, and not in the top bar of the others', async () => {
    setPhone(true);
    const { unmount } = mountShell('/tasks');
    expect(phoneCopilot() === null).toBe(true);
    unmount();
    mountShell('/agents');
    expect((await screen.findByRole('button', CARD)) !== null).toBe(true);
  });

  it.each(['/tasks', '/chat', '/mail'])('opens from the menu drawer on %s, where the top bar has no Copilot button', async (path) => {
    setPhone(true);
    mountShell(path);
    expect(screen.queryByRole('button', { name: 'Copilot' }) === null).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copilot' }));
    await sheet();
    expect(app.copilotOpen).toBe(true);
  }, 15000);

  it('has no Copilot row in the drawer without access to Copilot', async () => {
    setPhone(true);
    mountShell('/tasks', MODULES.filter((id) => id !== 'copilot'));
    fireEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    await screen.findByRole('dialog', { name: 'Menu' });
    expect(screen.queryByRole('button', { name: 'Copilot' }) === null).toBe(true);
  });

  it('opens the sheet from Home when Search says Ask Copilot', async () => {
    setPhone(true);
    mountShell('/home');
    fireEvent.click(await screen.findByRole('button', { name: 'Search' }));
    const input = await screen.findByPlaceholderText(/search/i);
    fireEvent.change(input, { target: { value: 'quarterly numbers' } });
    fireEvent.click(await screen.findByText(/Ask Copilot: /));
    await sheet();
    expect(app.copilotOpen).toBe(true);
  }, 15000);

  it('can be asked from Home', async () => {
    setPhone(true);
    mountShell('/home');
    expect((await screen.findByRole('textbox', { name: /ask|prompt/i })) !== null).toBe(true);
  });

  it('has no card above the phone width, where the top bar carries Copilot', async () => {
    setPhone(false);
    mountShell('/agents');
    await screen.findByRole('textbox', { name: /Search agents/i }, { timeout: 4000 });
    expect(screen.queryByText('Ask about your work, or have it done') === null).toBe(true);
  });

  it('leaves no Search button at the top of an open conversation or of compose', async () => {
    setPhone(true);
    const topSearch = () => screen.queryByRole('button', { name: /^Search( mail| chats)?$/ });
    const { unmount } = mountShell('/chat');
    expect(topSearch() !== null).toBe(true);
    fireEvent.click((await screen.findAllByText(/David: /, {}, { timeout: 4000 }))[0]);
    await waitFor(() => expect(topSearch() === null).toBe(true));
    unmount();
    act(() => setActiveConversationId(null));
    mountShell('/mail');
    await waitFor(() => expect(topSearch() !== null).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 }));
    await waitFor(() => expect(topSearch() === null).toBe(true));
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

  it('closes on browser back, and stays on the page', async () => {
    setPhone(true);
    mountShell('/agents');
    fireEvent.click(await screen.findByRole('button', CARD));
    await sheet();
    // happy-dom has no real history traversal: put the previous entry back and announce it.
    await act(async () => {
      window.history.replaceState(null, '', '/agents');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(app.copilotOpen).toBe(false);
    expect(app.activeModule).toBe('agents');
  });

  it('gives focus back to the Search button when a search closes', async () => {
    setPhone(true);
    mountShell('/mail');
    await screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 });
    const search = screen.getByRole('button', { name: 'Search mail' });
    fireEvent.click(search);
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement === search).toBe(true));
  });

  it('closes the chat search on browser back, and stays in Chat', async () => {
    setPhone(true);
    mountShell('/chat');
    fireEvent.click(await screen.findByRole('button', { name: 'Search chats' }, { timeout: 4000 }));
    await screen.findByRole('button', { name: 'Cancel' });
    // The search's own history entry is added after the first effects.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' }) === null).toBe(true));
    expect(app.activeModule).toBe('chat');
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
    mountShell('/agents');
    const button = await screen.findByRole('button', CARD);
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
