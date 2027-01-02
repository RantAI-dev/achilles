import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createDemoRuntime } from '../../../demo';
import { expectAbsent } from '../../../test/expectAbsent';
import { hereLine, LobbyPanelButtons } from '../MeetingLobby';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
  mountMeetingsPage,
} from './meetingPageHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

async function openLobby(title: string) {
  const demo = createDemoRuntime();
  const created = await createMeetingViaApi(demo, ALEX_ID, {
    title,
    kind: 'instant',
    participantIds: [JORDAN_ID],
    isLobbyEnabled: false,
  });
  setActiveMeetingId(created.id);
  mountMeetingsPage(demo, ALEX_ID);
  expect(await screen.findByRole('heading', { name: 'Ready to join?' })).toBeTruthy();
}

describe('the page before joining', () => {
  it('says when, who is in, and who you join as, with no call stage yet', async () => {
    await openLobby('Lobby Facts');
    expect(screen.getByText('Instant room')).toBeTruthy();
    expect(screen.getByText('No one else is here yet')).toBeTruthy();
    expect(screen.getByText(/Joining as Alex Morgan/).textContent).toBe('Joining as Alex Morgan · Host');
    expectAbsent(screen.queryByRole('button', { name: 'Leave meeting' }));
  });

  it('joins with the microphone and camera chosen in the lobby', async () => {
    const user = userEvent.setup();
    await openLobby('Lobby Choice');
    await user.click(screen.getByRole('button', { name: 'Turn off microphone' }));
    await user.click(screen.getByRole('button', { name: 'Turn off camera' }));
    expect(screen.getByText('Camera is off')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));

    const leave = await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    expectAbsent(screen.queryByRole('heading', { name: 'Ready to join?' }));
    const bar = leave.closest<HTMLElement>('[data-controls]')!;
    expect(within(bar).getByRole('button', { name: 'Turn on microphone' })).toBeTruthy();
    expect(within(bar).getByRole('button', { name: 'Turn on camera' })).toBeTruthy();
  }, 15000);
});

describe('LobbyPanelButtons pre-join count', () => {
  function liveMeeting(connected: boolean[]): MeetingDetail {
    const ids = [ALEX_ID, JORDAN_ID, 'user-third'];
    return {
      id: 'm-lobby-count',
      kind: 'instant',
      status: 'live',
      title: 'Lobby Count',
      hostId: ALEX_ID,
      calendarEventId: null,
      conversationId: null,
      isLobbyEnabled: false,
      isLocked: false,
      startedAt: null,
      endedAt: null,
      endReason: null,
      createdAt: '2026-12-09T09:00:00.000Z',
      updatedAt: '2026-12-09T09:00:00.000Z',
      participants: ids.map((userId, i) => ({
        userId,
        role: i === 0 ? 'host' : 'participant',
        admissionState: 'admitted',
        isConnected: connected[i],
      })),
    } as unknown as MeetingDetail;
  }

  it('counts who is in a live meeting before joining, not everyone invited', () => {
    render(
      <LobbyPanelButtons
        meeting={liveMeeting([true, true, false])}
        panel={null}
        onPanelChange={() => {}}
        unreadCount={0}
        notesAvailable={false}
      />
    );
    const button = screen.getByRole('button', { name: 'Participants' });
    // NumberFlow draws its digits in shadow DOM; the non-inert digit is the one shown.
    const shown = button.querySelector('number-flow-react')?.shadowRoot?.querySelector('.digit__num:not([inert])')?.textContent;
    expect(shown).toBe('2');
    cleanup();
  });
});

describe('hereLine', () => {
  const p = (name: string) => ({ name });
  it('names up to two people, then counts the rest', () => {
    expect(hereLine([])).toBe('No one else is here yet');
    expect(hereLine([p('Jordan Lee')])).toBe('Jordan is in the call');
    expect(hereLine([p('Jordan Lee'), p('Taylor Scott')])).toBe('Jordan and Taylor are in the call');
    expect(hereLine([p('Jordan Lee'), p('Taylor Scott'), p('Sam Park'), p('Riley Chen')])).toBe(
      'Jordan, Taylor and 2 more are in the call'
    );
  });
});
