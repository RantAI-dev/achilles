import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { PHONE_QUERY } from '../../../lib/phone';

const originalMatchMedia = window.matchMedia;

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
    <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={['calendar', 'chat']} migrated={['calendar', 'chat']}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>
          <AchillesShell />
        </TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

describe('calendar module menu on a phone', () => {
  it('starts out of the way at phone width, so the calendar keeps the full width', () => {
    setPhone(true);
    mountShell('/calendar');
    expect(screen.queryByLabelText(/^(Show|Hide) module menu$/) === null).toBe(true);
    expect(screen.queryByText('Calendars') === null).toBe(true);
  });

  it('stays open on a desktop', () => {
    setPhone(false);
    mountShell('/calendar');
    expect(screen.getByLabelText('Hide module menu').getAttribute('aria-pressed')).toBe('true');
  });

  it('opens in the side drawer from the menu button', async () => {
    setPhone(true);
    mountShell('/calendar');
    await userEvent.click(screen.getByRole('button', { name: /^Open menu/ }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Calendars')).toBeTruthy();
  });

  it('leaving the calendar for chat on a phone shows the chat list', async () => {
    setPhone(true);
    mountShell('/calendar');
    const tabs = screen.getByRole('navigation', { name: 'Primary navigation' });
    await userEvent.click(within(tabs).getByRole('button', { name: /^Chat/ }));
    expect(screen.getByRole('group', { name: 'Filter conversations' })).toBeTruthy();
  });
});
