import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { environmentManager, focusManager } from '@tanstack/query-core';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { AccessProvider } from '../../../api/AccessProvider';
import { RuntimeProvider, useRuntimeActions } from '../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../api/runtime';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { SessionGate } from '../../../auth/SessionGate';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { clearPersistedWorkspace } from '../../../data/persistence';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { MeetingControlBar } from '../MeetingControlBar';
import { MeetingsModule } from '../MeetingsModule';
import { useMeetingsCalendarBridge } from '../state/calendarBridge';
import { detailPollConfig } from '../state/detailPoll';
import type { MeetingSessionState } from '../state/useMeetingSession';
import { setActiveMeetingId } from '../state/meetingsNav';
import type { MeetingDetail } from '../../../api/clients/meetings';

const ALEX_ID = usersFixture[0].id;
const ALEX_NAME = usersFixture[0].name;
const JORDAN_ID = usersFixture[1].id;
const JORDAN_NAME = usersFixture[1].name;
const TAYLOR_ID = usersFixture[7].id;

// Fixture meeting with snapshot notes and action items (SEED_MEETINGS in seedData).
const FIXTURE_NOTES_MEETING_ID = 'a7ea9f50-e6c1-59e6-8e0c-838577f3c4bb';
const FIRST_ACTION_ITEM_TITLE = 'Finalize Q4 Product Launch Plan rollout dates';
// Fixture meeting Taylor Scott is invited to.
const TAYLOR_MEETING_ID = '7c68226e-377c-543e-b59c-03c34db09d9b';

function makeDataSourceForUser(userId: string) {
  return {
    ...seedWorkspaceDataSource,
    id: `seed-${userId}`,
    loadInitialSnapshot: () => ({
      ...seedWorkspaceDataSource.loadInitialSnapshot(),
      defaultUserId: userId,
    }),
  };
}

function mountMeetings(
  demo = createDemoRuntime(),
  userId = ALEX_ID,
  extra?: React.ReactNode
) {
  // Every mount starts with no persisted workspace. A provider that stayed 400 ms without a state
  // change saved its currentUserId, and a later mount in the same test would reopen as that user
  // instead of `userId`; on a loaded machine that happened between the Jordan and Alex mounts.
  clearPersistedWorkspace();
  demo.fetch.setActingUser(userId);
  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    demo
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  const view = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate
          runtime={runtime}
          navigate={() => {}}
          location={{ pathname: '/meetings', search: '' }}
        >
          <AchillesProvider dataSource={makeDataSourceForUser(userId)}>
            <div className="flex h-screen">
              <MeetingsSidebarSection />
              <div className="flex-1">
                <MeetingsModule />
              </div>
              {extra}
            </div>
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );

  return { view, demo, qc };
}

async function postDemo(
  demo: ReturnType<typeof createDemoRuntime>,
  userId: string,
  path: string,
  body: unknown = {}
): Promise<Response> {
  demo.fetch.setActingUser(userId);
  return demo.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createDemoMeetingViaApi(
  demo: ReturnType<typeof createDemoRuntime>,
  hostId: string,
  body: { title: string; kind: string; participantIds: string[]; isLobbyEnabled?: boolean }
): Promise<{ id: string }> {
  const res = await postDemo(demo, hostId, '/v1/meetings', body);
  return (await res.json()) as { id: string };
}

async function patchDemo(
  demo: ReturnType<typeof createDemoRuntime>,
  userId: string,
  path: string,
  body: unknown
): Promise<Response> {
  demo.fetch.setActingUser(userId);
  return demo.fetch(path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

interface DemoDetail {
  status: string;
  isLocked: boolean;
  isLobbyEnabled: boolean;
  endReason: string | null;
  participants: { userId: string; admissionState: string; isConnected: boolean }[];
}

async function getDemoDetail(
  demo: ReturnType<typeof createDemoRuntime>,
  userId: string,
  meetingId: string
): Promise<DemoDetail> {
  demo.fetch.setActingUser(userId);
  const res = await demo.fetch(`/v1/meetings/${meetingId}`);
  return (await res.json()) as DemoDetail;
}

function countFetchCalls(
  demo: ReturnType<typeof createDemoRuntime>,
  match: (path: string, init?: RequestInit) => boolean
): { calls: number } {
  const original = demo.fetch;
  const counter = { calls: 0 };
  demo.fetch = Object.assign(
    (path: string, init?: RequestInit) => {
      if (match(path, init)) counter.calls += 1;
      return original(path, init);
    },
    original
  ) as typeof original;
  return counter;
}

async function withFastPoll<T>(fn: () => Promise<T>): Promise<T> {
  const saved = detailPollConfig.fastMs;
  detailPollConfig.fastMs = 100;
  try {
    return await fn();
  } finally {
    detailPollConfig.fastMs = saved;
  }
}

// The full suite runs test files in parallel; the default 1 s lookup timeouts expire under load.
const ASYNC_FIND_TIMEOUT = { timeout: 8000 };
const POLL_WAIT = { timeout: 8000, interval: 50 };

beforeEach(() => {
  // @tanstack/query-core freezes its server check (`typeof window === 'undefined'`) at first
  // module evaluation, which disables refetch timers. A plain .test.ts file (meetingsState.test.ts)
  // importing this graph before the DOM attaches poisons every DOM file in the process, so the
  // meeting detail poll never refetches and the mic test's status never flips to live. Like
  // meetingPollVisibility.dom.test.tsx, restore client behavior while these tests render.
  environmentManager.setIsServer(() => false);
  focusManager.setFocused(true);
});

const DEFAULT_POLL = { ...detailPollConfig };

afterEach(async () => {
  cleanup();
  resetAllStores();
  Object.assign(detailPollConfig, DEFAULT_POLL);
  environmentManager.setIsServer(() => typeof window === 'undefined' || 'Deno' in globalThis);
  focusManager.setFocused(undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('MeetingsModule on the demo door', () => {
  it('host creates a meeting, joins, raises hand, and sends a reaction', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    mountMeetings(demo, ALEX_ID);

    const newBtns = await screen.findAllByRole('button', { name: 'New Meeting' });
    await user.click(newBtns[0]);

    const titleInput = await screen.findByLabelText('Meeting Title', ASYNC_FIND_TIMEOUT);
    await user.type(titleInput, 'Architecture Review');
    await user.click(await screen.findByRole('button', { name: 'Create Meeting' }, ASYNC_FIND_TIMEOUT));

    expect(await screen.findByRole('heading', { name: 'Architecture Review' })).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Raise hand' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Lower hand' })).toBeTruthy();
    expect(await screen.findByLabelText(`${ALEX_NAME} raised hand`, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'React' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: '👍' }));
    expect(await screen.findByLabelText(`${ALEX_NAME} reacted 👍`, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
  }, 30000); // Many sequential waits under load; a 15 s budget ran out at load 30 to 40.

  it('lobby flow: invitee waits, host admits, invitee connects without a click', async () => {
    const savedFastMs = detailPollConfig.fastMs;
    detailPollConfig.fastMs = 100;
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
        title: 'Lobby Sync',
        kind: 'instant',
        participantIds: [JORDAN_ID],
        isLobbyEnabled: true,
      });

      // Host joins first so the instant meeting is live.
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/join`);

      // Invitee Jordan opens the meeting and clicks Join meeting -> enters waiting room.
      setActiveMeetingId(created.id);
      const { qc } = mountMeetings(demo, JORDAN_ID);

      expect(await screen.findByRole('heading', { name: 'Lobby Sync' })).toBeTruthy();
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      expect(
        await screen.findByRole('heading', { name: 'Waiting for the host to let you in' }, ASYNC_FIND_TIMEOUT)
      ).toBeTruthy();

      // Host admits Jordan via the demo transport while Jordan's UI is polling.
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/admit`);
      demo.fetch.setActingUser(JORDAN_ID);
      // The lowered poll interval keeps the cadence real; the kick keeps the test fast under
      // parallel-suite load.
      await qc.invalidateQueries();

      // Jordan automatically connects on the next fast poll without clicking Join again.
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
      }, POLL_WAIT);
    } finally {
      detailPollConfig.fastMs = savedFastMs;
    }
  }, 15000);

  it('host sees Admit and Deny buttons and Deny shows the not-admitted view to the invitee', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Private Review',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: true,
    });

    // Jordan attempts to join and enters waiting state (409 meeting_not_admitted).
    const joinRes = await postDemo(demo, JORDAN_ID, `/v1/meetings/${created.id}/join`);
    expect(joinRes.status).toBe(409);

    // Host opens the meeting, sees Admit <name> and Deny <name>, and denies Jordan.
    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);

    expect(
      await screen.findByRole('button', { name: `Admit ${JORDAN_NAME}` }, ASYNC_FIND_TIMEOUT)
    ).toBeTruthy();
    const denyBtn = screen.getByRole('button', { name: `Deny ${JORDAN_NAME}` });
    await user.click(denyBtn);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: `Admit ${JORDAN_NAME}` })).toBeNull();
    }, POLL_WAIT);

    // Now Jordan tries to join and sees the not-admitted view: a fresh join
    // after a deny never went through the live lobby, so the declined copy
    // (reserved for a live lobby rejection) must not show.
    cleanup();
    resetAllStores();
    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID);
    expect(
      await screen.findByRole('heading', { name: 'Private Review' }, ASYNC_FIND_TIMEOUT)
    ).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(
      await screen.findByRole(
        'heading',
        { name: 'The host has not let you into this meeting' },
        ASYNC_FIND_TIMEOUT
      )
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'The host declined your request' })).toBeNull();
  }, 15000);

  it('a removed participant who clicks Join sees the not-admitted view, not declined', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Rejoin Room',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: false,
    });

    // Jordan joins, then the host removes him.
    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID);
    expect(await screen.findByRole('heading', { name: 'Rejoin Room' })).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/kick`);

    // Jordan sees the removed view; going back and re-joining shows
    // not-admitted, because the kick parked him as rejected.
    expect(
      await screen.findByRole('heading', { name: 'You were removed from the meeting' })
    ).toBeTruthy();
    // The kick moved the demo acting user to the host; restore Jordan before
    // the next UI join, which goes through the shared transport.
    demo.fetch.setActingUser(JORDAN_ID);
    await user.click(await screen.findByRole('button', { name: 'Back to room details' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(
      await screen.findByRole(
        'heading',
        { name: 'The host has not let you into this meeting' },
        ASYNC_FIND_TIMEOUT
      )
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'The host declined your request' })).toBeNull();
  }, 15000);

  it('host participant list shows mic status and offers Mute only while the mic is on', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Mic List Room',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: false,
    });

    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Mic List Room' })).toBeTruthy();

    // Before joining there is no media session, so no mic status shows.
    expect(screen.queryByLabelText('Microphone on')).toBeNull();
    expect(screen.queryByLabelText('Microphone off')).toBeNull();

    // The host joins; Jordan is on the simulated stage with his mic on. Scope the mic
    // assertions to Jordan's roster row: the stage or the host's own row also carries mic
    // labels, so a global query would pass without proving Jordan's status.
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    const roster = screen.getByText(/Participants \(/).parentElement!;
    const jordanRow = within(roster)
      .getByText(JORDAN_NAME)
      .closest('.justify-between');
    expect(jordanRow).not.toBeNull();
    expect(
      await within(jordanRow as HTMLElement).findByLabelText('Microphone on', undefined, {
        timeout: 8000,
      })
    ).toBeTruthy();

    const muteBtn = await screen.findByRole(
      'button',
      { name: `Mute ${JORDAN_NAME}` },
      ASYNC_FIND_TIMEOUT
    );
    expect(muteBtn.textContent).toContain('Mute');

    // Muting Jordan flips his status to off and removes the Mute action.
    await user.click(muteBtn);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: `Mute ${JORDAN_NAME}` })).toBeNull();
    }, POLL_WAIT);
    expect(
      await within(jordanRow as HTMLElement).findByLabelText('Microphone off', undefined, {
        timeout: 8000,
      })
    ).toBeTruthy();
  }, 15000);

  it('host Mute shows muted notice, Remove shows removed view, and End meeting for all shows ended view', async () => {
    // Each step waits for the next detail poll (5 s while connected); afterEach restores the cadence.
    detailPollConfig.fastMs = 100;
    detailPollConfig.slowMs = 200;
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Standup Room',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: false,
    });

    // Jordan connects to the room.
    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID);

    expect(await screen.findByRole('heading', { name: 'Standup Room' })).toBeTruthy();
    // Non-host sees no host controls.
    expect(screen.queryByRole('button', { name: 'Lock meeting' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Turn on lobby' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mute everyone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'End meeting for all' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Host controls' })).toBeNull();

    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    // Jordan is not the host: no Host controls after join either.
    expect(screen.queryByRole('button', { name: 'Host controls' })).toBeNull();

    // Host mutes Jordan -> Jordan sees "The host muted your microphone".
    await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/mute`);
    demo.fetch.setActingUser(JORDAN_ID);
    expect(await screen.findByText('The host muted your microphone')).toBeTruthy();

    // Host removes Jordan -> Jordan sees "You were removed from the meeting".
    await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/kick`);
    expect(
      await screen.findByRole('heading', { name: 'You were removed from the meeting' })
    ).toBeTruthy();

    // Host opens the room and clicks "End meeting for all".
    cleanup();
    resetAllStores();
    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Standup Room' })).toBeTruthy();
    // The heading renders before the host controls, so wait for the button rather than query it.
    // Host controls appear once the detail fetch lands, which can take several seconds on a loaded machine.
    await user.click(await screen.findByRole('button', { name: 'Host controls' }, { timeout: 12000 }));
    await user.click(await screen.findByRole('menuitem', { name: 'End meeting for all' }));

    await waitFor(() => {
      expect(screen.getAllByText('Ended · Ended by host').length).toBeGreaterThanOrEqual(1);
    });

    // Verify ended view when a participant was connected and host ends for all.
    const created2 = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Closing Sync',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    cleanup();
    resetAllStores();
    setActiveMeetingId(created2.id);
    mountMeetings(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Closing Sync' })).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'End meeting for all' }));
    expect(await screen.findByRole('heading', { name: 'This meeting has ended' })).toBeTruthy();
  }, 30000); // Host controls and the ended view each wait on a detail fetch; a 15 s budget ran out at load 30 to 40.

  it('opening a meeting whose detail is already ended shows the ended view with its reason', async () => {
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Closed Room',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });

    // The host ends the instant meeting before Jordan ever opens it.
    await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/end`);

    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID);

    expect(await screen.findByRole('heading', { name: 'Closed Room' })).toBeTruthy();
    expect(
      await screen.findByRole('heading', { name: 'This meeting has ended' })
    ).toBeTruthy();
    // The ended view carries the reason label (the sidebar badge carries it too).
    expect((await screen.findAllByText(/Ended by host/)).length).toBeGreaterThanOrEqual(1);
  }, 15000);

  it('calendar bridge createMeeting returns null and list shows newly created meetings', async () => {
    const demo = createDemoRuntime();
    let bridgeResult: unknown = 'unset';

    const BridgeProbe: React.FC = () => {
      const { createMeeting, meetings } = useAchilles();
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              bridgeResult = createMeeting({
                title: 'Calendar Linked',
                status: 'upcoming',
                timeLabel: 'Today',
                participantIds: [ALEX_ID],
              });
            }}
          >
            Probe Bridge
          </button>
          <span data-testid="bridge-count">{meetings.length}</span>
        </div>
      );
    };

    const user = userEvent.setup();
    const { qc } = mountMeetings(demo, ALEX_ID, <BridgeProbe />);

    await user.click(await screen.findByRole('button', { name: 'Probe Bridge' }, ASYNC_FIND_TIMEOUT));
    expect(bridgeResult).toBeNull();

    const initialCount = Number(screen.getByTestId('bridge-count').textContent);
    await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Bridge Listed Meeting',
      kind: 'scheduled',
      participantIds: [JORDAN_ID],
    });
    await qc.invalidateQueries();

    expect(await screen.findByText('Bridge Listed Meeting')).toBeTruthy();
    await waitFor(() => {
      expect(Number(screen.getByTestId('bridge-count').textContent)).toBeGreaterThan(
        initialCount
      );
    }, POLL_WAIT);
  }, 15000);
});

describe('MeetingControlBar media failures', () => {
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

  function mountFailingControlBar() {
    const fail = () => Promise.reject(new Error('picker cancelled'));
    const session = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      setMicrophone: fail,
      setCamera: fail,
      setScreenShare: fail,
      setHandRaised: fail,
      sendReaction: fail,
      attach: () => () => {},
      leave: () => Promise.resolve(),
    } as unknown as MediaSession;
    const meeting = {
      status: 'live',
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
          <AchillesProvider dataSource={makeDataSourceForUser(ALEX_ID)}>
            <Toaster />
            <MeetingControlBar meeting={meeting} sessionState={sessionState} />
          </AchillesProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
  }

  it('a rejected screen-share toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(await screen.findByRole('button', { name: 'Share screen' }, ASYNC_FIND_TIMEOUT));

    expect(await screen.findByText('Could not share your screen')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Share screen' })).toBeTruthy();
  }, 15000);

  it('a rejected microphone toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(await screen.findByRole('button', { name: 'Turn off microphone' }, ASYNC_FIND_TIMEOUT));

    expect(await screen.findByText('Could not update your microphone')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
  }, 15000);

  it('a rejected camera toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(await screen.findByRole('button', { name: 'Turn off camera' }, ASYNC_FIND_TIMEOUT));

    expect(await screen.findByText('Could not update your camera')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off camera' })).toBeTruthy();
  }, 15000);

  it('a rejected raise-hand toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(await screen.findByRole('button', { name: 'Raise hand' }, ASYNC_FIND_TIMEOUT));

    expect(await screen.findByText('Could not update your hand')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Raise hand' })).toBeTruthy();
  }, 15000);

  it('a rejected reaction shows a plain toast', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(await screen.findByRole('button', { name: 'React' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: '👍' }));

    expect(await screen.findByText('Could not send your reaction')).toBeTruthy();
  }, 15000);
});

describe('Meetings plan scenarios', () => {
  it('auto-join after admit is single-flight and mints a fresh token on the next join', async () => {
    await withFastPoll(async () => {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
        title: 'Token Freshness',
        kind: 'instant',
        participantIds: [JORDAN_ID],
        isLobbyEnabled: true,
      });
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/join`);

      const joins = countFetchCalls(
        demo,
        (path, init) => path === `/v1/meetings/${created.id}/join` && init?.method === 'POST'
      );

      setActiveMeetingId(created.id);
      const { qc } = mountMeetings(demo, JORDAN_ID);
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      expect(
        await screen.findByRole('heading', { name: 'Waiting for the host to let you in' }, ASYNC_FIND_TIMEOUT)
      ).toBeTruthy();
      // The manual join above is the baseline; each later join must mint a fresh token.
      const manualJoins = joins.calls;

      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/admit`);
      demo.fetch.setActingUser(JORDAN_ID);
      await qc.invalidateQueries();
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
      }, POLL_WAIT);

      // Several polls pass while connected; the auto-join must not fire again.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(joins.calls).toBe(manualJoins + 1);

      await user.click(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT));
      expect(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      expect(joins.calls).toBe(manualJoins + 2);
    });
  }, 15000);

  it('the waiting view leaves on idle plus pending when a scheduled meeting was ended by the host', async () => {
    await withFastPoll(async () => {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
        title: 'Scheduled Close',
        kind: 'scheduled',
        participantIds: [JORDAN_ID],
        isLobbyEnabled: true,
      });
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/join`);

      setActiveMeetingId(created.id);
      const { qc } = mountMeetings(demo, JORDAN_ID);
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      expect(
        await screen.findByRole('heading', { name: 'Waiting for the host to let you in' }, ASYNC_FIND_TIMEOUT)
      ).toBeTruthy();

      // The host ends the live scheduled meeting; the demo returns it to idle with Jordan pending.
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/end`);
      await qc.invalidateQueries();

      expect(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    });
  }, 15000);

  it('a locked meeting shows the locked view from a join', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Locked Room',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    await patchDemo(demo, ALEX_ID, `/v1/meetings/${created.id}`, { isLocked: true });

    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(
      await screen.findByRole('heading', { name: 'This meeting is locked' })
    ).toBeTruthy();
  }, 15000);

  const mountJordanJoined = async (
    demo: ReturnType<typeof createDemoRuntime>,
    user: ReturnType<typeof userEvent.setup>,
    title: string,
    extra?: React.ReactNode,
    created?: { id: string }
  ): Promise<{ id: string }> => {
    created ??= await createDemoMeetingViaApi(demo, ALEX_ID, {
      title,
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID, extra);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    return created;
  };

  const isJordanConnected = async (
    demo: ReturnType<typeof createDemoRuntime>,
    meetingId: string
  ): Promise<boolean> => {
    const detail = await getDemoDetail(demo, JORDAN_ID, meetingId);
    return detail.participants.find((p) => p.userId === JORDAN_ID)?.isConnected ?? false;
  };

  it('the session leaves on unmount', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await mountJordanJoined(demo, user, 'Leave On Unmount');
    await waitFor(async () => expect(await isJordanConnected(demo, created.id)).toBe(true), POLL_WAIT);
    cleanup();
    await waitFor(async () => expect(await isJordanConnected(demo, created.id)).toBe(false), POLL_WAIT);
  }, 15000);

  it('the session leaves on switching meetings', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const first = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Leave Switch First',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    const second = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Leave Switch Second',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    await mountJordanJoined(demo, user, 'Leave Switch First', undefined, first);
    await waitFor(async () => expect(await isJordanConnected(demo, first.id)).toBe(true), POLL_WAIT);

    await act(async () => {
      setActiveMeetingId(second.id);
    });
    expect(await screen.findByRole('heading', { name: 'Leave Switch Second' })).toBeTruthy();
    await waitFor(async () => expect(await isJordanConnected(demo, first.id)).toBe(false), POLL_WAIT);
  }, 15000);

  it('the session leaves on a persona switch', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    let runtimeActions: { setActingUser: (id: string) => void } | null = null;
    const PersonaProbe: React.FC = () => {
      runtimeActions = useRuntimeActions();
      return null;
    };
    const created = await mountJordanJoined(demo, user, 'Leave Persona', <PersonaProbe />);
    await waitFor(async () => expect(await isJordanConnected(demo, created.id)).toBe(true), POLL_WAIT);
    await waitFor(() => expect(runtimeActions).not.toBeNull(), POLL_WAIT);
    runtimeActions!.setActingUser(ALEX_ID);
    await waitFor(async () => expect(await isJordanConnected(demo, created.id)).toBe(false), POLL_WAIT);
  }, 15000);

  it('a guest sees no New Meeting button and no Push to Tasks', async () => {
    setActiveMeetingId(TAYLOR_MEETING_ID);
    mountMeetings(createDemoRuntime(), TAYLOR_ID);

    expect(await screen.findByRole('heading', { name: 'Northstar enterprise pilot kickoff' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New Meeting' })).toBeNull();
    // The meeting has snapshot notes, so the panel renders; guests get no push button.
    expect(await screen.findByText('Minutes')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Push to Tasks' })).toBeNull();
  }, 15000);

  it('a second Push to Tasks click creates no second task, and the pushed set resets on reset', async () => {
    const user = userEvent.setup();
    const TasksProbe: React.FC = () => {
      const { tasks } = useAchilles();
      const matching = tasks.filter((t) => t.title === FIRST_ACTION_ITEM_TITLE).length;
      return <span data-testid="pushed-task-count">{matching}</span>;
    };

    setActiveMeetingId(FIXTURE_NOTES_MEETING_ID);
    mountMeetings(createDemoRuntime(), ALEX_ID, <TasksProbe />);

    const pushBtn = (await screen.findAllByRole('button', { name: 'Push to Tasks' }))[0];
    await user.click(pushBtn);
    await waitFor(() => {
      expect(screen.getByTestId('pushed-task-count').textContent).toBe('1');
    }, POLL_WAIT);

    await user.click(await screen.findByRole('button', { name: 'Pushed to Tasks' }, ASYNC_FIND_TIMEOUT));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(screen.getByTestId('pushed-task-count').textContent).toBe('1');

    resetAllStores();
    // The reset also clears the selected meeting, so select the notes meeting again.
    await act(async () => {
      setActiveMeetingId(FIXTURE_NOTES_MEETING_ID);
    });
    expect(await screen.findByRole('heading', { name: 'Weekly product sync' })).toBeTruthy();
    await user.click((await screen.findAllByRole('button', { name: 'Push to Tasks' }))[0]);
    await waitFor(() => {
      expect(screen.getByTestId('pushed-task-count').textContent).toBe('2');
    }, POLL_WAIT);
  }, 15000);

  it('the Minutes and Transcript tabs show only for a meeting that has notes', async () => {
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'No Notes Yet',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'No Notes Yet' })).toBeTruthy();
    expect(screen.queryByText('Minutes')).toBeNull();
    expect(screen.queryByText('Transcript')).toBeNull();

    cleanup();
    resetAllStores();
    setActiveMeetingId(FIXTURE_NOTES_MEETING_ID);
    mountMeetings(demo, ALEX_ID);
    expect(await screen.findByText('Minutes')).toBeTruthy();
    expect(await screen.findByText('Transcript')).toBeTruthy();
  }, 15000);

  it('host clicks lock, lobby, mute-all, mute and remove apply to the demo store', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Host Clicks',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });

    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'Lock meeting' }));
    await waitFor(async () => {
      const detail = await getDemoDetail(demo, ALEX_ID, created.id);
      expect(detail.isLocked).toBe(true);
    }, POLL_WAIT);
    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'Unlock meeting' }));
    await waitFor(async () => {
      const detail = await getDemoDetail(demo, ALEX_ID, created.id);
      expect(detail.isLocked).toBe(false);
    }, POLL_WAIT);

    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'Turn on lobby' }));
    await waitFor(async () => {
      const detail = await getDemoDetail(demo, ALEX_ID, created.id);
      expect(detail.isLobbyEnabled).toBe(true);
    }, POLL_WAIT);
    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'Turn off lobby' }));
    await waitFor(async () => {
      const detail = await getDemoDetail(demo, ALEX_ID, created.id);
      expect(detail.isLobbyEnabled).toBe(false);
    }, POLL_WAIT);

    // Mute-all mutes the only remote invitee on the host's stage.
    await user.click(await screen.findByRole('button', { name: 'Host controls' }, ASYNC_FIND_TIMEOUT));
    await user.click(await screen.findByRole('menuitem', { name: 'Mute everyone' }));
    expect(await screen.findByLabelText(`${JORDAN_NAME} muted`, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    // With Jordan's mic off, the panel offers no Mute for him (it only shows
    // while his mic is on), so the per-person Mute click is gone; remove him.
    expect(screen.queryByRole('button', { name: `Mute ${JORDAN_NAME}` })).toBeNull();
    await user.click(await screen.findByRole('button', { name: `Remove ${JORDAN_NAME}` }, ASYNC_FIND_TIMEOUT));
    await waitFor(async () => {
      const detail = await getDemoDetail(demo, ALEX_ID, created.id);
      expect(detail.participants.find((p) => p.userId === JORDAN_ID)?.admissionState).toBe(
        'rejected'
      );
    }, POLL_WAIT);
  }, 15000);

  it('camera, microphone, screen share and Lower hand clicks change tile and button state', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Tile State',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Turn off microphone' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByLabelText(`${ALEX_NAME} muted`, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn on microphone' })).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Turn on microphone' }, ASYNC_FIND_TIMEOUT));
    await waitFor(() => {
      expect(screen.queryByLabelText(`${ALEX_NAME} muted`)).toBeNull();
    }, POLL_WAIT);

    await user.click(await screen.findByRole('button', { name: 'Turn off camera' }, ASYNC_FIND_TIMEOUT));
    expect(screen.getByRole('button', { name: 'Turn on camera' })).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Turn on camera' }, ASYNC_FIND_TIMEOUT));
    expect(screen.getByRole('button', { name: 'Turn off camera' })).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Share screen' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByText('Sharing screen')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop sharing' })).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Stop sharing' }, ASYNC_FIND_TIMEOUT));
    expect(screen.getByRole('button', { name: 'Share screen' })).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Raise hand' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByLabelText(`${ALEX_NAME} raised hand`, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Lower hand' }, ASYNC_FIND_TIMEOUT));
    await waitFor(() => {
      expect(screen.queryByLabelText(`${ALEX_NAME} raised hand`)).toBeNull();
    }, POLL_WAIT);
    expect(screen.getByRole('button', { name: 'Raise hand' })).toBeTruthy();
  }, 15000);

  it('the calendar bridge is empty without meetings access and filled with it', async () => {
    const BridgeCountProbe: React.FC = () => {
      const { meetings } = useMeetingsCalendarBridge(ALEX_ID);
      return <span data-testid="bridge-length">{meetings.length}</span>;
    };

    const renderBridge = (capabilities: string[]) => {
      const demo = createDemoRuntime();
      demo.fetch.setActingUser(ALEX_ID);
      const runtime = createAppRuntime(
        { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
        demo
      );
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={capabilities} migrated={['meetings']}>
              <BridgeCountProbe />
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );
      return { demo };
    };

    renderBridge([]);
    await waitFor(() => {
      expect(screen.getByTestId('bridge-length').textContent).toBe('0');
    }, POLL_WAIT);

    cleanup();
    renderBridge(['meetings']);
    await waitFor(() => {
      expect(Number(screen.getByTestId('bridge-length').textContent)).toBeGreaterThan(0);
    }, POLL_WAIT);
  }, 15000);

  it('the host list flips the meeting to Live when the host joins it', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createDemoMeetingViaApi(demo, ALEX_ID, {
      title: 'Host List Live',
      kind: 'instant',
      participantIds: [],
    });

    setActiveMeetingId(created.id);
    mountMeetings(demo, ALEX_ID);

    const row = await screen.findByRole('button', { name: /Host List Live/ }, ASYNC_FIND_TIMEOUT);
    expect(within(row).getByText('Not started')).toBeTruthy();

    await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await waitFor(() => {
      const current = screen.getByRole('button', { name: /Host List Live/ });
      expect(within(current).getByText('Live')).toBeTruthy();
    }, POLL_WAIT);
  }, 15000);
});
