import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createAppRuntime } from '../../../api/runtime';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { SessionGate } from '../../../auth/SessionGate';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { resetAllStores } from '../../../store/resetRegistry';
import { MeetingControlBar } from '../MeetingControlBar';
import { MeetingsModule } from '../MeetingsModule';
import { detailPollConfig } from '../state/detailPoll';
import type { MeetingSessionState } from '../state/useMeetingSession';
import { setActiveMeetingId } from '../state/meetingsNav';
import type { MeetingDetail } from '../../../api/clients/meetings';

const ALEX_ID = usersFixture[0].id;
const ALEX_NAME = usersFixture[0].name;
const JORDAN_ID = usersFixture[1].id;
const JORDAN_NAME = usersFixture[1].name;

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

afterEach(async () => {
  cleanup();
  resetAllStores();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('MeetingsModule on the demo door', () => {
  it('host creates a meeting, joins, raises hand, and sends a reaction', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    mountMeetings(demo, ALEX_ID);

    const newBtns = await screen.findAllByRole('button', { name: 'New Meeting' });
    await user.click(newBtns[0]);

    const titleInput = await screen.findByLabelText('Meeting Title');
    await user.type(titleInput, 'Architecture Review');
    await user.click(screen.getByRole('button', { name: 'Create Meeting' }));

    expect(await screen.findByRole('heading', { name: 'Architecture Review' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Raise hand' }));
    expect(await screen.findByRole('button', { name: 'Lower hand' })).toBeTruthy();
    expect(await screen.findByLabelText(`${ALEX_NAME} raised hand`)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'React' }));
    await user.click(await screen.findByRole('menuitem', { name: '👍' }));
    expect(await screen.findByLabelText(`${ALEX_NAME} reacted 👍`)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Leave meeting' }));
    expect(await screen.findByRole('button', { name: 'Join meeting' })).toBeTruthy();
  }, 15000);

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
      mountMeetings(demo, JORDAN_ID);

      expect(await screen.findByRole('heading', { name: 'Lobby Sync' })).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Join meeting' }));
      expect(
        await screen.findByRole('heading', { name: 'Waiting for the host to let you in' })
      ).toBeTruthy();

      // Host admits Jordan via the demo transport while Jordan's UI is polling.
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/admit`);
      demo.fetch.setActingUser(JORDAN_ID);

      // Jordan automatically connects on the next fast poll without clicking Join again.
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
      });
    } finally {
      detailPollConfig.fastMs = savedFastMs;
    }
  }, 15000);

  it('host sees Admit and Deny buttons and Deny shows the declined view to the invitee', async () => {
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
      await screen.findByRole('button', { name: `Admit ${JORDAN_NAME}` }, { timeout: 4000 })
    ).toBeTruthy();
    const denyBtn = screen.getByRole('button', { name: `Deny ${JORDAN_NAME}` });
    await user.click(denyBtn);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: `Admit ${JORDAN_NAME}` })).toBeNull();
    });

    // Now Jordan tries to join and sees the declined view.
    cleanup();
    resetAllStores();
    setActiveMeetingId(created.id);
    mountMeetings(demo, JORDAN_ID);
    expect(
      await screen.findByRole('heading', { name: 'Private Review' }, { timeout: 4000 })
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(
      await screen.findByRole(
        'heading',
        { name: 'The host declined your request' },
        { timeout: 4000 }
      )
    ).toBeTruthy();
  }, 15000);

  it('host Mute shows muted notice, Remove shows removed view, and End meeting for all shows ended view', async () => {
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

    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' })).toBeTruthy();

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
    await user.click(screen.getByRole('button', { name: 'End meeting for all' }));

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
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'End meeting for all' }));
    expect(await screen.findByRole('heading', { name: 'This meeting has ended' })).toBeTruthy();
  }, 15000);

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

    await user.click(screen.getByRole('button', { name: 'Probe Bridge' }));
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
    });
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

    await user.click(screen.getByRole('button', { name: 'Share screen' }));

    expect(await screen.findByText('Could not share your screen')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Share screen' })).toBeTruthy();
  }, 15000);

  it('a rejected microphone toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(screen.getByRole('button', { name: 'Turn off microphone' }));

    expect(await screen.findByText('Could not update your microphone')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
  }, 15000);

  it('a rejected camera toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(screen.getByRole('button', { name: 'Turn off camera' }));

    expect(await screen.findByText('Could not update your camera')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off camera' })).toBeTruthy();
  }, 15000);

  it('a rejected raise-hand toggle shows a plain toast and keeps the button truthful', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(screen.getByRole('button', { name: 'Raise hand' }));

    expect(await screen.findByText('Could not update your hand')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Raise hand' })).toBeTruthy();
  }, 15000);

  it('a rejected reaction shows a plain toast', async () => {
    const user = userEvent.setup();
    mountFailingControlBar();

    await user.click(screen.getByRole('button', { name: 'React' }));
    await user.click(await screen.findByRole('menuitem', { name: '👍' }));

    expect(await screen.findByText('Could not send your reaction')).toBeTruthy();
  }, 15000);
});
