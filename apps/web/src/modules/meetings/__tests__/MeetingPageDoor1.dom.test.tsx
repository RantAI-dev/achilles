import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDemoRuntime } from '../../../demo';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

// Door 1: the demo runtime uses the simulated media session (demo/media/simulatedSession.ts).
// The meeting page must show the same layouts there as on a real room.

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

describe('meeting page on the simulated stage (Door 1)', () => {
  it('a host joins, shares the screen: the screen layout, the presenting card, and the device chevron', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createMeetingViaApi(demo, ALEX_ID, {
      title: 'Door One Share',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    mountMeetingsPage(demo, ALEX_ID);

    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose microphone' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose camera' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Share screen' }));
    expect(await screen.findByText('You are presenting', undefined, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Stage' }).getAttribute('data-layout')).toBe('screen');
    }, { timeout: 8000 });
    expect(screen.getByText('Sharing screen')).toBeTruthy();

    // The stage card holds the one "Stop sharing"; the bar's share button returns after stopping.
    await user.click(screen.getByRole('button', { name: 'Stop sharing' }));
    expect(await screen.findByRole('button', { name: 'Share screen' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
  }, 20000);

  it('the layout menu switches the simulated stage to gallery', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createMeetingViaApi(demo, ALEX_ID, {
      title: 'Door One Layout',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    mountMeetingsPage(demo, ALEX_ID);

    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    await user.click(screen.getByRole('button', { name: 'Layout' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Gallery view' }));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Stage' }).getAttribute('data-mode')).toBe('gallery');
    });
  }, 15000);
});
