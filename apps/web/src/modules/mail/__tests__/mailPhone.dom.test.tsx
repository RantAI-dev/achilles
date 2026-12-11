import { afterEach, describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessProvider } from '../../../api/AccessProvider';
import { AchillesShell } from '../../../components/layout/AchillesShell';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { PHONE_QUERY } from '../../../lib/phone';
import { AchillesProvider } from '../../../store/AchillesContext';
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

function mountMail() {
  window.history.replaceState(null, '', '/mail');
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

const composeButton = () => screen.findByRole('button', { name: 'Compose' }, { timeout: 4000 });

afterEach(() => {
  act(() => setMailSearchOpen(false));
  window.matchMedia = originalMatchMedia;
});

describe('mail on a phone', () => {
  it('opens compose as a full page and sends once To and the message are filled', async () => {
    setPhone(true);
    mountMail();
    fireEvent.click(await composeButton());
    const form = await screen.findByRole('form', { name: 'New email' });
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
    await screen.findByRole('form', { name: 'New email' });
    // Contact suggestions take the place of the message while To is empty, so fill To first.
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'someone@rantai.test' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close compose' }));
    expect(await screen.findByRole('button', { name: 'Keep editing' })).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New email' })).toBeNull());
  });

  it('opens an email full screen and goes back to the list', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    fireEvent.click(screen.getAllByRole('button', { name: /Taylor Scott/ })[0]);
    const back = await screen.findByRole('button', { name: 'Back to inbox' });
    expect(screen.queryByRole('button', { name: 'Compose' })).toBeNull();
    fireEvent.click(back);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Compose' })).not.toBeNull());
  });

  it('shows the search pill with Cancel, which closes it', async () => {
    setPhone(true);
    mountMail();
    await composeButton();
    act(() => setMailSearchOpen(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Compose' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Compose' })).not.toBeNull());
  });

  it('keeps the desktop compose dialog above the phone width', async () => {
    setPhone(false);
    mountMail();
    fireEvent.click(await composeButton());
    expect(await screen.findByRole('dialog')).not.toBeNull();
    expect(screen.queryByRole('form', { name: 'New email' })).toBeNull();
  });
});
