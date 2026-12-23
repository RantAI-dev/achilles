// The event popover: the calendar named as the sidebar names it, guests folded to one line, the
// description, and Edit and Cancel Event as icons for the organizer only.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ME } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { GRACE_ID, installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers, timedEvent } from './calendarFullDay.harness';
import { openAllHours } from './openAllHours';

beforeEach(() => {
  installLayoutStubs();
  openAllHours();
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const guests = [
  { userId: GRACE_ID, displayName: 'Grace Hopper', rsvp: 'accepted' },
  { userId: ME.user.id, displayName: ME.user.displayName, rsvp: 'needs_action' },
];

// Answers need calendar.rsvp on the caller.
const withRsvp = {
  'GET /v1/auth/me': () =>
    Response.json({
      ...ME,
      organization: { ...ME.organization, role: 'owner' },
      capabilities: ['calendar', 'calendar.settings', 'calendar.events', 'calendar.rsvp', 'contacts', 'teams', 'chat'],
    }),
};

async function open(over: Record<string, unknown>) {
  const row = { ...timedEvent('ev-pop', 'Design review', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z'), ...over };
  // The team list names the team calendar, as in the sidebar.
  await mountView('day', '2026-12-15', { events: [row], handlers: { ...teamBusyHandlers([]), ...withRsvp } });
  const user = userEvent.setup();
  await user.click(await screen.findByText('Design review'));
  await screen.findByRole('button', { name: 'Close event details' });
  return { user, pop: screen.getByRole('dialog') };
}

describe('event popover', () => {
  it('names the calendar as the sidebar does and shows the description', async () => {
    const { pop } = await open({ layer: 'team', description: 'Walk through the new onboarding screens.' });
    expect(pop.textContent).toContain('Core Platform');
    expect(pop.textContent).not.toContain('TEAM CALENDAR');
    expect(within(pop).getByText('Walk through the new onboarding screens.').className).toContain('line-clamp-3');
  });

  it('folds the guests to one line that opens the list', async () => {
    const { user, pop } = await open({ organizerId: GRACE_ID, organizerDisplayName: 'Grace Hopper', attendees: guests });
    const toggle = within(pop).getByRole('button', { name: /2 people · 1 going/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')?.hasAttribute('inert')).toBe(true);
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')?.hasAttribute('inert')).toBe(false);
    // An invited guest answers in the footer; the organizer's actions are not there.
    expect(within(pop).getByRole('button', { name: 'Propose new time' })).toBeTruthy();
    expectAbsent(within(pop).queryByRole('button', { name: 'Edit' }));
  });

  it('gives the organizer Edit and Cancel Event as icons, and no guest line for an event of their own', async () => {
    const { pop } = await open({});
    expect(within(pop).getByRole('button', { name: 'Edit' }).textContent).toBe('Edit');
    expect(within(pop).getByRole('button', { name: 'Cancel Event' })).toBeTruthy();
    expectAbsent(within(pop).queryByRole('button', { name: /people/ }));
  });
});
