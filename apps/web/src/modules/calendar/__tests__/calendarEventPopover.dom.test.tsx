// The event popover: the calendar the event is on, guests folded to one line, the description,
// and Edit and Cancel Event (asked twice) as icons for the organizer only.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ME } from '../../../auth/__tests__/fakeServer';
import { expectAbsent } from '../../../test/expectAbsent';
import { AT, GRACE_ID, TEAM_ID, installLayoutStubs, mountView, restoreLayoutStubs, teamBusyHandlers, timedEvent } from './calendarFullDay.harness';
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
const withRsvp = (role: string) => ({
  'GET /v1/auth/me': () =>
    Response.json({
      ...ME,
      organization: { ...ME.organization, role },
      capabilities: ['calendar', 'calendar.settings', 'calendar.events', 'calendar.rsvp', 'contacts', 'teams', 'chat'],
    }),
});

async function open(over: Record<string, unknown>, role = 'owner', teams?: Record<string, unknown>[]) {
  const row = { ...timedEvent('ev-pop', 'Design review', '2026-12-15T10:00:00.000Z', '2026-12-15T11:00:00.000Z'), ...over };
  // The team list names the team calendar, as in the sidebar.
  const { calls } = await mountView('day', '2026-12-15', { events: [row], handlers: { ...teamBusyHandlers([]), 'DELETE /v1/calendar/events/ev-pop': () => new Response(null, { status: 204 }), ...withRsvp(role), ...(teams && { 'GET /v1/teams': () => Response.json({ data: teams, nextCursor: null }) }) } });
  const user = userEvent.setup();
  await user.click(await screen.findByText('Design review'));
  await screen.findByRole('button', { name: 'Close event details' });
  return { user, calls, pop: screen.getByRole('dialog') };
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
    expectAbsent(within(pop).queryByRole('button', { name: /person|people/ }));
  });

  it('names the team the event is on, not the viewer’s first team', async () => {
    const team = (id: string, name: string) => ({ id, handle: name, name, description: '', leadId: GRACE_ID, autoSpace: false, defaultSpaceId: null, memberCount: 2, createdAt: AT, updatedAt: AT });
    const { pop } = await open({ layer: 'team', teamId: 'team-eng' }, 'owner', [team(TEAM_ID, 'Core Platform'), team('team-eng', 'Engineering')]);
    expect(pop.textContent).toContain('Engineering');
  });

  it('names Meeting rooms for a guest, who has no rooms calendar in the sidebar', async () => {
    const { pop } = await open({ layer: 'rooms', organizerId: GRACE_ID, organizerDisplayName: 'Grace Hopper', attendees: guests }, 'guest');
    expect(pop.textContent).toContain('Meeting rooms');
  });

  it('opens the guest list on its own when the organizer has a proposed time', async () => {
    const { pop } = await open({ attendees: [{ ...guests[0], rsvp: 'tentative', proposedStartAt: '2026-12-15T12:00:00.000Z', proposedEndAt: '2026-12-15T13:00:00.000Z' }] });
    expect(within(pop).getByRole('button', { name: /1 person/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('asks once more before Cancel Event cancels', async () => {
    const { user, calls, pop } = await open({});
    const cancels = () => calls.filter((c) => c.method === 'DELETE').length;
    await user.click(within(pop).getByRole('button', { name: 'Cancel Event' }));
    expect(document.activeElement?.textContent).toBe('Confirm cancel');
    expect(cancels()).toBe(0);
    // A press must not move focus: Safari would, and the pill would be gone before the click.
    const confirm = within(pop).getByRole('button', { name: 'Confirm cancel' });
    expect(fireEvent.mouseDown(confirm)).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(cancels()).toBe(1));
  });
});
