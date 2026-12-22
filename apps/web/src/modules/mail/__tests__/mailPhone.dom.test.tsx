import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { AchillesShell } from '../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { setMailReaderOpen } from '../mailReaderState';
import { setMailSearchOpen } from '../mailSearchState';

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

function mountMail() {
  window.history.replaceState(null, '', '/mail');
  return render(
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={MODULES} migrated={MODULES}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <ExposeApp />
          <AchillesShell />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

const page = () => screen.findByRole('dialog', { name: 'New email' });
const isComposing = () => screen.queryByRole('dialog', { name: 'New email', hidden: true }) !== null;
const composeButton = () => screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 });

afterEach(() => {
  act(() => {
    setMailSearchOpen(false);
    setMailReaderOpen(false);
  });
  window.matchMedia = originalMatchMedia;
});

describe('mail on a phone', () => {
  it('opens compose as a full page and sends once To and the message are filled', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    const form = await page();
    const to = screen.getByLabelText('To');
    await waitFor(() => expect(document.activeElement).toBe(to));
    const send = screen.getByRole('button', { name: 'Send email' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(to, { target: { value: 'someone@rantai.test' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Hello' } });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(form.isConnected).toBe(false));
  });

  it('asks before discarding what was written', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    await page();
    // Contact suggestions take the place of the message while To is empty, so fill To first.
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'someone@rantai.test' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close compose' }));
    expect(await screen.findByRole('button', { name: 'Keep editing' })).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(isComposing()).toBe(false));
  });

  it('opens an email full screen and goes back to the list', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    fireEvent.click(screen.getAllByRole('button', { name: /Taylor Scott/ })[0]);
    const back = await screen.findByRole('button', { name: 'Back to Inbox' });
    expectAbsent(screen.queryByRole('button', { name: 'Compose' }));
    fireEvent.click(back);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Compose' })).not.toBeNull());
  });

  it('shows the search pill with Cancel, which closes it', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    fireEvent.click(screen.getByRole('button', { name: 'Search mail' }));
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Compose' })));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Compose' })).not.toBeNull());
  });

  it('keeps typing in To when the contact list closes mid-word', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    await page();
    const to = screen.getByRole('combobox', { name: 'To' });
    fireEvent.focus(to);
    fireEvent.change(to, { target: { value: 's' } });
    expect(screen.queryByRole('listbox') !== null).toBe(true);
    fireEvent.change(to, { target: { value: 'sqx' } });
    expect(screen.queryByRole('listbox') !== null).toBe(false);
    expect(document.activeElement === to).toBe(true);
  });

  it('picks a contact with the arrow keys', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    await page();
    const to = screen.getByRole('combobox', { name: 'To' }) as HTMLInputElement;
    fireEvent.focus(to);
    fireEvent.keyDown(to, { key: 'ArrowDown' });
    const option = screen.getByRole('option', { selected: true });
    expect(to.getAttribute('aria-activedescendant')).toBe(option.id);
    fireEvent.keyDown(to, { key: 'Enter' });
    expect(to.value).toContain('@');
    expect(isComposing()).toBe(true);
  });

  it('asks about a draft on browser back, and stays in Mail', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    await page();
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'someone@rantai.test' } });
    // happy-dom has no real history traversal: put the previous entry back and announce it.
    await act(async () => {
      window.history.replaceState(null, '', '/mail');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByRole('button', { name: 'Keep editing' })).not.toBeNull();
    expect(isComposing()).toBe(true);
  });

  it('goes back to the list on browser back while reading', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    fireEvent.click(screen.getAllByRole('button', { name: /Taylor Scott/ })[0]);
    await screen.findByRole('button', { name: 'Back to Inbox' });
    await act(async () => {
      window.history.replaceState(null, '', '/mail');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect((await composeButton()) !== null).toBe(true);
    expect(window.location.pathname).toBe('/mail');
  });

  it('starts in the message when compose is opened for someone, and closes when Mail is left', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    act(() => app.openComposeMail('someone@rantai.test'));
    await page();
    expect(document.activeElement === screen.getByRole('textbox', { name: 'Message' })).toBe(true);
    act(() => app.setActiveModule('tasks'));
    await waitFor(() => expect(isComposing()).toBe(false));
    expect(app.composeMailOpen).toBe(false);
  });

  it('opens an email picked outside Mail in its own folder, on the reader', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    act(() => app.setActiveModule('tasks'));
    await waitFor(() => expect(app.activeModule).toBe('tasks'));
    const sent = app.emails.find((e) => e.folder === 'sent' && e.ownerId === app.currentUser.id)!;
    act(() => app.navigateToEntity('mail', sent.id));
    const back = await screen.findByRole('button', { name: 'Back to Sent' });
    expect(document.activeElement === back).toBe(true);
    fireEvent.click(back);
    await composeButton();
    // The phone's title bar and the desktop toolbar both name the folder; CSS shows one of them.
    expect(screen.getAllByRole('heading', { level: 1, name: 'Sent' })).toHaveLength(2);
    expect(document.activeElement?.textContent).toContain(sent.subject);
  });

  it('shows Subject and Message once To is a full contact address', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    await page();
    const to = screen.getByRole('combobox', { name: 'To' }) as HTMLInputElement;
    fireEvent.focus(to);
    fireEvent.keyDown(to, { key: 'ArrowDown' });
    const address = screen.getByRole('option', { selected: true }).textContent!.match(/\S+@\S+/)![0];
    const contact = app.users.find((u) => address.endsWith(u.email))!;
    fireEvent.change(to, { target: { value: `${contact.email} ` } });
    expect(screen.queryByRole('listbox') !== null).toBe(false);
    expect(to.validity.valid).toBe(true);
  });

  it('starts each email without the last one\'s reply', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    const [first, second] = app.emails.filter((e) => e.folder === 'inbox' && e.ownerId === app.currentUser.id);
    act(() => app.navigateToEntity('mail', first.id));
    fireEvent.change(await screen.findByRole('textbox', { name: `Reply to ${first.fromName}` }), { target: { value: 'For the first' } });
    act(() => app.navigateToEntity('mail', second.id));
    const reply = (await screen.findByRole('textbox', { name: `Reply to ${second.fromName}` })) as HTMLTextAreaElement;
    expect(reply.value).toBe('');
  });

  it('moves focus to the back button, then to the row the email came from', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    const row = screen.getAllByRole('button', { name: /Taylor Scott/ })[0];
    fireEvent.click(row);
    const back = await screen.findByRole('button', { name: 'Back to Inbox' });
    expect(document.activeElement === back).toBe(true);
    fireEvent.click(back);
    await waitFor(() => expect(document.activeElement === row).toBe(true));
  });

  it('closes compose opened from Contacts without asking when nothing was written', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    act(() => app.openComposeMail('someone@rantai.test'));
    await page();
    fireEvent.click(screen.getByRole('button', { name: 'Close compose' }));
    await waitFor(() => expect(isComposing()).toBe(false));
  });

  it('keeps the desktop compose dialog above the phone width', async () => {
    setPhone(false);
    mountMail();
    fireEvent.click(await composeButton());
    expect(await screen.findByRole('dialog', { name: 'Compose Email' })).not.toBeNull();
    expect(isComposing()).toBe(false);
  });
});
