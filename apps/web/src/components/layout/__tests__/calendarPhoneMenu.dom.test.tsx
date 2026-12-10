import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessProvider } from '../../../api/AccessProvider';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AchillesShell } from '../AchillesShell';
import { PHONE_QUERY } from '../CalendarPhoneMenu';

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
  it('starts closed at phone width, so the drawer does not cover the calendar', () => {
    setPhone(true);
    mountShell('/calendar');
    expect(screen.getByLabelText('Show module menu').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByLabelText('Close module menu')).toBeNull();
  });

  it('stays open on a desktop', () => {
    setPhone(false);
    mountShell('/calendar');
    expect(screen.getByLabelText('Hide module menu').getAttribute('aria-pressed')).toBe('true');
  });

  it('opened on a phone, a tap on the scrim beside the drawer closes it', async () => {
    setPhone(true);
    mountShell('/calendar');
    await userEvent.click(screen.getByLabelText('Show module menu'));
    await userEvent.click(screen.getByLabelText('Close module menu'));
    expect(screen.getByLabelText('Show module menu').getAttribute('aria-pressed')).toBe('false');
  });

  it('leaving the calendar for chat on a phone opens the menu again, so the chat list shows', async () => {
    setPhone(true);
    mountShell('/calendar');
    await userEvent.click(screen.getByRole('button', { name: /^Chat/ }));
    expect(screen.getByLabelText('Hide module menu').getAttribute('aria-pressed')).toBe('true');
  });
});
