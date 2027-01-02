import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { AchillesProvider } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingControlBar } from '../MeetingControlBar';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MeetingSessionState } from '../state/useMeetingSession';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  dataSourceForUser,
  expectEveryButtonNamed,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
  mountMeetingsPage,
  stubMatchMedia,
} from './meetingPageHarness';

// Fixture meeting with snapshot notes (SEED_MEETINGS in seedData).
const FIXTURE_NOTES_MEETING_ID = 'a7ea9f50-e6c1-59e6-8e0c-838577f3c4bb';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

function bar(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-controls]');
  if (!element) throw new Error('the control bar is not rendered');
  return element;
}

async function openMeeting(title: string, userId = ALEX_ID, participantIds = [JORDAN_ID], isLobbyEnabled = false) {
  const demo = createDemoRuntime();
  const created = await createMeetingViaApi(demo, ALEX_ID, {
    title,
    kind: 'instant',
    participantIds,
    isLobbyEnabled,
  });
  setActiveMeetingId(created.id);
  mountMeetingsPage(demo, userId);
  expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
  return { demo, created };
}

describe('meeting control bar, before and after join', () => {
  it('names every bar button, and the host sees Host controls before join', async () => {
    await openMeeting('Bar Before Join');
    expect(within(bar()).getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Turn off camera' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Join meeting' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Participants' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(bar()).getByRole('button', { name: 'Host controls' })).toBeTruthy();
    expectAbsent(within(bar()).queryByRole('button', { name: 'Leave meeting' }));
    expectEveryButtonNamed(bar());
  });

  it('after join: share, react, hand, layout and Leave are on the bar, and every button is named', async () => {
    const user = userEvent.setup();
    await openMeeting('Bar After Join');
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    for (const name of ['Share screen', 'React', 'Raise hand', 'Layout', 'Leave options', 'Host controls']) {
      expect(within(bar()).getByRole('button', { name })).toBeTruthy();
    }
    expectEveryButtonNamed(bar());
  });

  it('the layout menu switches the stage view and offers no picture in picture where the browser lacks it', async () => {
    const user = userEvent.setup();
    await openMeeting('Layout Switch');
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);

    await user.click(screen.getByRole('button', { name: 'Layout' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Gallery view' }));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Stage' }).getAttribute('data-mode')).toBe('gallery');
    });
    await user.click(screen.getByRole('button', { name: 'Layout' }));
    expectAbsent(screen.queryByRole('menuitem', { name: 'Picture in picture' }));
    await user.keyboard('{Escape}');
  });

  it('the host menu lists the lock, lobby, mute-all and end actions, and Mute everyone only while live', async () => {
    const user = userEvent.setup();
    await openMeeting('Host Menu Items');
    await user.click(screen.getByRole('button', { name: 'Host controls' }));
    expect(await screen.findByRole('menuitem', { name: 'Lock meeting' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Turn on lobby' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'End meeting for all' })).toBeTruthy();
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);
    // The meeting turns live on the detail poll after join, so the item appears a little later.
    await user.click(screen.getByRole('button', { name: 'Host controls' }));
    expect(await screen.findByRole('menuitem', { name: 'Mute everyone' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
  }, 15000);

  it('the host chat switch item patches isChatEnabled via usePatchMeeting', async () => {
    const user = userEvent.setup();
    const { demo, created } = await openMeeting('Host Chat Toggle');

    await user.click(screen.getByRole('button', { name: 'Host controls' }));
    const turnOff = await screen.findByRole('menuitem', { name: 'Turn off chat' });
    await user.click(turnOff);

    await waitFor(async () => {
      const res = await demo.fetch(`/v1/meetings/${created.id}`);
      const detail = (await res.json()) as MeetingDetail;
      expect(detail.isChatEnabled).toBe(false);
    });

    await user.click(screen.getByRole('button', { name: 'Host controls' }));
    const turnOn = await screen.findByRole('menuitem', { name: 'Turn on chat' });
    await user.click(turnOn);

    await waitFor(async () => {
      const res = await demo.fetch(`/v1/meetings/${created.id}`);
      const detail = (await res.json()) as MeetingDetail;
      expect(detail.isChatEnabled).toBe(true);
    });
  }, 15000);

  it('Participants toggles the side column, with aria-pressed following the state', async () => {
    const user = userEvent.setup();
    await openMeeting('Panel Toggle');
    const toggle = screen.getByRole('button', { name: 'Participants' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Close participants' })).toBeTruthy();

    await user.click(toggle);
    expectAbsent(screen.queryByRole('button', { name: 'Close participants' }));
    expect(screen.getByRole('button', { name: 'Participants' }).getAttribute('aria-pressed')).toBe('false');

    await user.click(screen.getByRole('button', { name: 'Participants' }));
    await user.click(screen.getByRole('button', { name: 'Close participants' }));
    expectAbsent(screen.queryByRole('button', { name: 'Close participants' }));
  });

  it('a meeting with notes opens the Notes panel by default, and the Notes button closes it', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    setActiveMeetingId(FIXTURE_NOTES_MEETING_ID);
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('button', { name: 'Close notes' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Notes' }).getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Close notes' }));
    expectAbsent(screen.queryByRole('button', { name: 'Close notes' }));
  });

  it('below 640 px the centre keeps mic, camera and Leave, and the rest moves into More', async () => {
    const user = userEvent.setup();
    const restore = stubMatchMedia({ '(min-width: 1024px)': false });
    try {
      await openMeeting('Narrow Bar');
      await user.click(screen.getByRole('button', { name: 'Join meeting' }));
      expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

      expect(within(bar()).getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
      expect(within(bar()).getByRole('button', { name: 'More' })).toBeTruthy();
      expectAbsent(within(bar()).queryByRole('button', { name: 'Share screen' }));
      expectAbsent(within(bar()).queryByRole('button', { name: 'React' }));

      await user.click(screen.getByRole('button', { name: 'More' }));
      expect(await screen.findByRole('menuitem', { name: 'Share screen' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: '👍' })).toBeTruthy();
      await user.keyboard('{Escape}');
    } finally {
      restore();
    }
  }, 15000);
});

describe('a narrow bar on a screen wider than a phone', () => {
  it('keeps Participants and Host controls on a second row, since no phone top row holds them', async () => {
    const user = userEvent.setup();
    // A 460 px bar in a window wider than a phone: a narrow window, or the side panel open.
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.hasAttribute('data-controls') ? ({ width: 460, height: 72 } as DOMRect) : original.call(this);
    };
    const restore = stubMatchMedia({ '(min-width: 1024px)': false });
    try {
      await openMeeting('Narrow Window');
      await user.click(screen.getByRole('button', { name: 'Join meeting' }));
      expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      for (const name of ['Participants', 'Host controls']) {
        expect(within(bar()).getByRole('button', { name }).closest('.hidden') === null).toBe(true);
      }
    } finally {
      restore();
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  }, 15000);
});

describe('inline device failure in the bar', () => {
  const snapshot: MediaSessionSnapshot = {
    connection: 'connected',
    participants: [
      {
        identity: 'id-local',
        userId: ALEX_ID,
        isLocal: true,
        micOn: true,
        cameraOn: true,
        screenSharing: false,
        isSpeaking: false,
        handRaised: false,
      },
    ],
    reactions: [],
    mutedByHost: false,
    disconnectReason: null,
  };

  it('a refused device switch shows the message on the bar as a status line, not only as a toast', async () => {
    const user = userEvent.setup();
    const session = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      attach: () => () => {},
      leave: () => Promise.resolve(),
      listDevices: () =>
        Promise.resolve([
          { deviceId: 'mic-1', label: 'Built-in microphone' },
          { deviceId: 'mic-2', label: 'Headset microphone' },
        ]),
      getActiveDevice: () => 'mic-1',
      switchDevice: () => Promise.reject(new Error('busy')),
    } as unknown as MediaSession;
    const meeting = {
      status: 'live',
      title: 'Device Failure',
      participants: [{ admissionState: 'admitted' }],
    } as unknown as MeetingDetail;
    const sessionState: MeetingSessionState = {
      phase: 'connected',
      session,
      snapshot,
      errorMessage: null,
      join: () => Promise.resolve(),
      leave: () => Promise.resolve(),
      resetPhase: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <Toaster />
            <MeetingControlBar meeting={meeting} sessionState={sessionState} />
          </AchillesProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    await user.click(screen.getByRole('button', { name: 'Choose microphone' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Headset microphone' }));
    const message = await screen.findByText('Could not change the device');
    expect(message.getAttribute('role')).toBe('status');
  });
});

describe('pre-join count in a live meeting', () => {
  it('counts who is in the call, not everyone invited, before joining', () => {
    const meeting = {
      id: 'm-prejoin-count',
      kind: 'instant',
      status: 'live',
      title: 'Prejoin Count',
      hostId: ALEX_ID,
      participants: [
        { userId: ALEX_ID, role: 'host', admissionState: 'admitted', isConnected: true },
        { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', isConnected: true },
        { userId: 'user-third', role: 'participant', admissionState: 'admitted', isConnected: false },
      ],
    } as unknown as MeetingDetail;
    const sessionState: MeetingSessionState = {
      phase: 'idle',
      session: null,
      snapshot: null,
      errorMessage: null,
      join: () => Promise.resolve(),
      leave: () => Promise.resolve(),
      resetPhase: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <Toaster />
            <MeetingControlBar
              meeting={meeting}
              sessionState={sessionState}
              panel={null}
              onPanelChange={() => {}}
            />
          </AchillesProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    const participantsButton = screen.getByRole('button', { name: 'Participants' });
    // NumberFlow draws its digits in shadow DOM; the non-inert digit is the one shown.
    const shown = participantsButton.querySelector('number-flow-react')?.shadowRoot?.querySelector('.digit__num:not([inert])')?.textContent;
    expect(shown).toBe('2');
    expect(screen.getByText('2 people')).toBeTruthy();
    expectAbsent(screen.queryByText('3 people'));
  });
});
