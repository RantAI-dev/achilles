import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { useState } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import type { MediaSessionAdapter } from '../../../api/media/mediaSession';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../api/runtime';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { SessionGate } from '../../../auth/SessionGate';
import { MeetingsSidebarSection } from '../../../components/layout/MeetingsSidebarSection';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { clearPersistedWorkspace } from '../../../data/persistence';
import { createDemoRuntime } from '../../../demo';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { useCallWindowBottomInset } from '../../calls/state/callWindowInset';
import { MeetingLayer } from '../MeetingLayer';
import { readMeetingChatSeenSeq } from '../chat/meetingChatSeen';
import { detailPollConfig } from '../state/detailPoll';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  dataSourceForUser,
  postDemo,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';
import { FakeMediaSession, MEETING_ID, T2, makeActiveRec, makeMeeting, wsRec } from './recordingConsentHarness';

const POLL_WAIT = { timeout: 8000, interval: 50 };

type Demo = ReturnType<typeof createDemoRuntime>;

function InsetProbe() {
  return <output data-testid="call-window-inset">{useCallWindowBottomInset()}</output>;
}

/** A shell-shaped mount: the page slot shows only on the meetings module; the layer sits beside it. */
function ShellLike() {
  const { activeModule, setActiveModule } = useAchilles();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const active = activeModule === 'meetings';
  return (
    <div className="flex h-screen">
      <div className="flex flex-col gap-2 p-2">
        <button type="button" onClick={() => setActiveModule('home')}>
          Go home
        </button>
        <button type="button" onClick={() => setActiveModule('meetings')}>
          Go meetings
        </button>
      </div>
      <MeetingsSidebarSection />
      <div className="relative flex-1">
        {active && <div ref={setSlot} data-meeting-slot className="h-full w-full" />}
        <MeetingLayer slot={slot} active={active} allowed phoneDetailOpen={false} />
      </div>
      <InsetProbe />
      <Toaster />
    </div>
  );
}

function mountAway(demo: Demo, userId: string = JORDAN_ID) {
  clearPersistedWorkspace();
  window.history.replaceState(null, '', '/meetings');
  demo.fetch.setActingUser(userId);
  const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SessionGate runtime={runtime} navigate={() => {}} location={{ pathname: '/meetings', search: '' }}>
          <AchillesProvider dataSource={dataSourceForUser(userId)}>
            <MeetingRosterSync />
            <ShellLike />
          </AchillesProvider>
        </SessionGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
  return { view, qc };
}

function countJoins(demo: Demo, meetingId: string): { calls: number } {
  const original = demo.fetch;
  const counter = { calls: 0 };
  demo.fetch = Object.assign(
    (path: string, init?: RequestInit) => {
      if (path === `/v1/meetings/${meetingId}/join` && init?.method === 'POST') counter.calls += 1;
      return original(path, init);
    },
    original
  ) as typeof original;
  return counter;
}

async function isConnected(demo: Demo, userId: string, meetingId: string): Promise<boolean> {
  demo.fetch.setActingUser(userId);
  const res = await demo.fetch(`/v1/meetings/${meetingId}`);
  const detail = (await res.json()) as {
    participants: { userId: string; isConnected: boolean }[];
  };
  return detail.participants.find((p) => p.userId === userId)?.isConnected ?? false;
}

async function createRoom(demo: Demo, title: string, isLobbyEnabled = false): Promise<{ id: string }> {
  return createMeetingViaApi(demo, ALEX_ID, {
    title,
    kind: 'instant',
    participantIds: [JORDAN_ID],
    isLobbyEnabled,
  });
}

async function goModule(user: ReturnType<typeof userEvent.setup>, label: 'Go home' | 'Go meetings') {
  await user.click(await screen.findByRole('button', { name: label }, ASYNC_FIND_TIMEOUT));
}

async function joinAs(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
  expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
}

const meetingWindow = () => screen.findByRole('region', { name: 'Meeting window' }, ASYNC_FIND_TIMEOUT);

beforeEach(() => {
  setupMeetingPageEnvironment();
  setActiveMeetingId(null);
});

afterEach(async () => {
  await teardownMeetingPageEnvironment();
});

describe('a meeting seen from another module', () => {
  it('stays connected away and back, joins once, and keeps its audio elements', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createRoom(demo, 'Away Stay Room');
    const joins = countJoins(demo, created.id);
    setActiveMeetingId(created.id);
    const { view } = mountAway(demo);
    await goModule(user, 'Go meetings');
    await joinAs(user);
    await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, created.id)).toBe(true), POLL_WAIT);

    const audioBefore = view.container.querySelector('audio');
    expect(audioBefore).not.toBeNull();

    await goModule(user, 'Go home');
    const win = await meetingWindow();
    expect(within(win).getByText('Away Stay Room')).toBeTruthy();
    await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, created.id)).toBe(true), POLL_WAIT);

    await goModule(user, 'Go meetings');
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(view.container.querySelector('audio')).toBe(audioBefore);
    expect(joins.calls).toBe(1);
    expectAbsent(screen.queryByRole('region', { name: 'Meeting window' }));
  }, 20000);

  it('toggles microphone and camera from the floating window, and leaves in one press', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createRoom(demo, 'Away Controls Room');
    setActiveMeetingId(created.id);
    mountAway(demo);
    await goModule(user, 'Go meetings');
    await joinAs(user);

    await goModule(user, 'Go home');
    const win = await meetingWindow();
    await user.click(within(win).getByRole('button', { name: 'Mute microphone' }));
    expect(await within(win).findByRole('button', { name: 'Unmute microphone' })).toBeTruthy();
    const cameraWasOn = within(win).queryByRole('button', { name: 'Turn camera off' }) !== null;
    await user.click(
      within(win).getByRole('button', { name: cameraWasOn ? 'Turn camera off' : 'Turn camera on' })
    );
    expect(
      await within(win).findByRole('button', { name: cameraWasOn ? 'Turn camera on' : 'Turn camera off' }, ASYNC_FIND_TIMEOUT)
    ).toBeTruthy();

    await user.click(within(win).getByRole('button', { name: 'Back to meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await goModule(user, 'Go home');
    const again = await meetingWindow();
    await user.click(within(again).getByRole('button', { name: 'Leave meeting' }));
    await waitFor(() => expectAbsent(screen.queryByRole('region', { name: 'Meeting window' })), POLL_WAIT);
    await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, created.id)).toBe(false), POLL_WAIT);

    await goModule(user, 'Go meetings');
    expect(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
  }, 20000);

  it('shows the recording mark in the floating window while recording runs away', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createRoom(demo, 'Away Recording Room');
    setActiveMeetingId(created.id);
    mountAway(demo, ALEX_ID);
    await goModule(user, 'Go meetings');
    await joinAs(user);
    await user.click(await screen.findByRole('button', { name: 'Start recording' }, ASYNC_FIND_TIMEOUT));
    expect(await screen.findByRole('img', { name: 'Recording in progress' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await goModule(user, 'Go home');
    const win = await meetingWindow();
    expect(within(win).getByRole('img', { name: 'Recording in progress' })).toBeTruthy();
  }, 20000);

  it('keeps chat unread while away and shows no stale preview on return', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createRoom(demo, 'Away Chat Room');
    setActiveMeetingId(created.id);
    const { qc } = mountAway(demo);
    await goModule(user, 'Go meetings');
    await joinAs(user);
    await user.click(await screen.findByRole('button', { name: /^Chat/ }, ASYNC_FIND_TIMEOUT));

    await goModule(user, 'Go home');
    await meetingWindow();
    const seenBefore = readMeetingChatSeenSeq(undefined, JORDAN_ID, created.id);

    demo.fetch.setActingUser(ALEX_ID);
    const sent = await demo.fetch(`/v1/meetings/${created.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'away-hello-1' },
      body: JSON.stringify({ body: 'Away hello' }),
    });
    expect(sent.status).toBe(201);
    demo.fetch.setActingUser(JORDAN_ID);
    await act(async () => {
      await qc.invalidateQueries();
    });
    // Give the live delivery every chance to mark the message read; it must not while away.
    await waitFor(() => {
      const hit = qc
        .getQueryCache()
        .getAll()
        .some((q) => JSON.stringify(q.state.data ?? null).includes('Away hello'));
      expect(hit || readMeetingChatSeenSeq(undefined, JORDAN_ID, created.id) !== seenBefore).toBe(true);
    }, POLL_WAIT).catch(() => {});
    await act(async () => {});
    expect(readMeetingChatSeenSeq(undefined, JORDAN_ID, created.id)).toBe(seenBefore);

    await goModule(user, 'Go meetings');
    expect(await screen.findByText('Away hello', undefined, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expectAbsent(document.querySelector('[data-meeting-chat-preview]') as unknown);
    await waitFor(
      () => expect(readMeetingChatSeenSeq(undefined, JORDAN_ID, created.id)).toBeGreaterThan(seenBefore),
      POLL_WAIT
    );
  }, 25000);

  it('waits in the lobby while away and connects when admitted', async () => {
    const savedPoll = { ...detailPollConfig };
    detailPollConfig.fastMs = 100;
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createRoom(demo, 'Away Lobby Room', true);
      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/join`);
      setActiveMeetingId(created.id);
      const { qc } = mountAway(demo);
      await goModule(user, 'Go meetings');
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      expect(
        await screen.findByRole('heading', { name: 'Waiting for the host to let you in' }, ASYNC_FIND_TIMEOUT)
      ).toBeTruthy();

      await goModule(user, 'Go home');
      expect(await screen.findByText('Waiting to be let in', undefined, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      const pill = screen.getByRole('region', { name: 'Meeting' });
      expect(within(pill).getByText('Away Lobby Room')).toBeTruthy();
      expect(within(pill).getByRole('button', { name: 'Back to meeting' })).toBeTruthy();

      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/admit`);
      demo.fetch.setActingUser(JORDAN_ID);
      await act(async () => {
        await qc.invalidateQueries();
      });
      await meetingWindow();
      expectAbsent(screen.queryByText('Waiting to be let in') as unknown);
      await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, created.id)).toBe(true), POLL_WAIT);
    } finally {
      Object.assign(detailPollConfig, savedPoll);
    }
  }, 25000);

  it('announces removal while away and clears the floating window', async () => {
    const savedPoll = { ...detailPollConfig };
    detailPollConfig.fastMs = 100;
    detailPollConfig.slowMs = 200;
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createRoom(demo, 'Away Removed Room');
      setActiveMeetingId(created.id);
      const { qc } = mountAway(demo);
      await goModule(user, 'Go meetings');
      await joinAs(user);
      await goModule(user, 'Go home');
      await meetingWindow();

      await postDemo(demo, ALEX_ID, `/v1/meetings/${created.id}/participants/${JORDAN_ID}/kick`);
      demo.fetch.setActingUser(JORDAN_ID);
      await act(async () => {
        await qc.invalidateQueries();
      });
      expect(await screen.findByText('You were removed from the meeting', undefined, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      await waitFor(() => expectAbsent(screen.queryByRole('region', { name: 'Meeting window' })), POLL_WAIT);
    } finally {
      Object.assign(detailPollConfig, savedPoll);
    }
  }, 25000);

  it('asks before switching away from a live meeting, and Stay keeps it', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const first = await createRoom(demo, 'Switch First Room');
    const second = await createRoom(demo, 'Switch Second Room');
    setActiveMeetingId(first.id);
    mountAway(demo);
    await goModule(user, 'Go meetings');
    await joinAs(user);

    await act(async () => {
      setActiveMeetingId(second.id);
    });
    const dialog = await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);
    expect(within(dialog).getByText('Leave Switch First Room?')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
    await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')), POLL_WAIT);
    expect(await screen.findByRole('heading', { name: 'Switch First Room' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
    await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, first.id)).toBe(true), POLL_WAIT);

    await act(async () => {
      setActiveMeetingId(second.id);
    });
    const again = await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);
    await user.click(within(again).getByRole('button', { name: 'Leave' }));
    expect(await screen.findByRole('heading', { name: 'Switch Second Room' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, first.id)).toBe(false), POLL_WAIT);
  }, 25000);

  it('switches freely while idle, with no dialog', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const first = await createRoom(demo, 'Idle Switch First');
    const second = await createRoom(demo, 'Idle Switch Second');
    setActiveMeetingId(first.id);
    mountAway(demo);
    await goModule(user, 'Go meetings');
    expect(await screen.findByRole('heading', { name: 'Idle Switch First' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();

    await act(async () => {
      setActiveMeetingId(second.id);
    });
    expect(await screen.findByRole('heading', { name: 'Idle Switch Second' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expectAbsent(screen.queryByRole('alertdialog'));
  }, 20000);

  it('keeps the session when the meeting list reorders under it', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const first = await createRoom(demo, 'Pinned First Room');
    const joins = countJoins(demo, first.id);
    setActiveMeetingId(null);
    const { qc } = mountAway(demo);
    await goModule(user, 'Go meetings');
    expect(await screen.findByRole('heading', { name: 'Pinned First Room' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    await joinAs(user);

    await createRoom(demo, 'Pinned Newer Room');
    demo.fetch.setActingUser(JORDAN_ID);
    await act(async () => {
      await qc.invalidateQueries();
    });
    expect(await screen.findByText('Pinned Newer Room', undefined, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Pinned First Room' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
    expect(joins.calls).toBe(1);
    await waitFor(async () => expect(await isConnected(demo, JORDAN_ID, first.id)).toBe(true), POLL_WAIT);
  }, 25000);

  it('reserves the control bar again after returning from another module', async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(this: HTMLElement) {
      const inBar = this.closest?.('[data-stage-box]') && this.querySelector?.('[aria-label="Leave meeting"]');
      if (inBar) {
        return { top: 600, bottom: 700, left: 0, right: 100, width: 100, height: 100, x: 0, y: 600, toJSON() {} } as DOMRect;
      }
      return originalRect.call(this);
    };
    const inset = () => Number(screen.getByTestId('call-window-inset').textContent ?? 0);
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createRoom(demo, 'Inset Return Room');
      setActiveMeetingId(created.id);
      mountAway(demo);
      await goModule(user, 'Go meetings');
      await joinAs(user);
      await waitFor(() => expect(inset()).toBeGreaterThan(0), POLL_WAIT);

      await goModule(user, 'Go home');
      await meetingWindow();
      await waitFor(() => expect(inset()).toBe(0), POLL_WAIT);

      await goModule(user, 'Go meetings');
      expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      await waitFor(() => expect(inset()).toBeGreaterThan(0), POLL_WAIT);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      Object.defineProperty(window, 'innerHeight', { value: originalInnerHeight, configurable: true });
    }
  }, 25000);

  it('opens New Meeting while a meeting is away', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const created = await createRoom(demo, 'Away New Meeting Room');
    setActiveMeetingId(created.id);
    mountAway(demo, ALEX_ID);
    await goModule(user, 'Go meetings');
    await joinAs(user);

    await goModule(user, 'Go home');
    await meetingWindow();
    await user.click(screen.getByRole('button', { name: 'New Meeting' }));
    expect(await screen.findByLabelText('Meeting Title', undefined, ASYNC_FIND_TIMEOUT)).toBeTruthy();
  }, 20000);

  it('switches meetings while waiting in the lobby, with no dialog', async () => {
    const savedPoll = { ...detailPollConfig };
    detailPollConfig.fastMs = 100;
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const first = await createRoom(demo, 'Waiting Switch First', true);
      const second = await createRoom(demo, 'Waiting Switch Second');
      await postDemo(demo, ALEX_ID, `/v1/meetings/${first.id}/join`);
      setActiveMeetingId(first.id);
      mountAway(demo);
      await goModule(user, 'Go meetings');
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      expect(
        await screen.findByRole('heading', { name: 'Waiting for the host to let you in' }, ASYNC_FIND_TIMEOUT)
      ).toBeTruthy();

      await user.click(await screen.findByRole('button', { name: /Waiting Switch Second/ }, ASYNC_FIND_TIMEOUT));
      expect(await screen.findByRole('heading', { name: 'Waiting Switch Second' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
      expectAbsent(screen.queryByRole('alertdialog'));
      expect(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    } finally {
      Object.assign(detailPollConfig, savedPoll);
    }
  }, 25000);
});

/** The fake-transport mount: an enforced recording can only be driven this way, not on the demo door. */
function mountConsentAway() {
  const fakeWs = createFakeBrowserWs();
  const socketPromise = fakeWs.connectAndOpen();
  const sessions: FakeMediaSession[] = [];
  const consentCalls: { decision: string }[] = [];
  // The shell user (the seed persona) sits in the meeting, as the consent checks require.
  let currentMeeting = makeMeeting({
    participants: [
      { userId: 'host-1', role: 'host', admissionState: 'admitted', isConnected: true, participantId: 'participant-host-1' },
      { userId: ALEX_ID, role: 'participant', admissionState: 'admitted', isConnected: false, participantId: 'participant-alex' },
    ],
  });
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      const path = req.path.split('?')[0];
      if (req.method === 'GET' && path === '/v1/meetings') {
        return { data: [currentMeeting], nextCursor: null } as T;
      }
      if (req.method === 'GET' && path === `/v1/meetings/${MEETING_ID}`) {
        return { ...currentMeeting } as T;
      }
      if (req.method === 'POST' && path === `/v1/meetings/${MEETING_ID}/join`) {
        return {
          serverUrl: 'wss://livekit.local',
          token: 'tok-1',
          identity: 'user-1-id',
          activeRecording: currentMeeting.activeRecording ?? null,
        } as T;
      }
      if (req.method === 'PUT' && req.path.endsWith('/consent')) {
        const body = req.body as { decision: string; connectionId: string; revision: number };
        consentCalls.push(body);
        return { connectionId: body.connectionId, decision: body.decision, revision: body.revision, decidedAt: T2 } as T;
      }
      if (path.startsWith(`/v1/meetings/${MEETING_ID}/recordings`)) {
        return { data: [], nextCursor: null } as T;
      }
      if (path.startsWith(`/v1/meetings/${MEETING_ID}/messages`)) {
        return { data: [], nextCursor: null } as T;
      }
      throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
    },
  };
  const adapter: MediaSessionAdapter = {
    async connect(opts) {
      const session = new FakeMediaSession(opts, false, 'PA_away');
      sessions.push(session);
      return session;
    },
  };
  const runtime: RuntimeHandle = {
    ws: fakeWs.ws,
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    },
    setActingUser: () => {},
    resetDemo: () => {},
    mediaAdapter: () => adapter,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  setActiveMeetingId(MEETING_ID);
  const view = render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <TooltipProvider>
            <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
              <MeetingRosterSync />
              <ShellLike />
            </AchillesProvider>
          </TooltipProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );
  const localMicOn = () =>
    sessions[0]?.getSnapshot().participants.find((p) => p.isLocal)?.micOn ?? null;
  return {
    view,
    qc,
    sessions,
    consentCalls,
    localMicOn,
    stop: () => {
      view.unmount();
      fakeWs.ws.disconnect();
    },
    enforceRecording(recordingId: string) {
      // The server's detail names the opt-in recording from now on, as a live answer would.
      currentMeeting = {
        ...currentMeeting,
        activeRecording: { ...makeActiveRec(recordingId), isConsentEnforced: true, isOptIn: true },
      };
    },
    async liveRecording(recordingId: string) {
      currentMeeting = {
        ...currentMeeting,
        activeRecording: { ...makeActiveRec(recordingId), isConsentEnforced: true, isOptIn: true },
      };
      await socketPromise;
      await act(async () => {
        fakeWs.socket().receive(
          wsRec(`evt-${recordingId}`, recordingId, 'recording', T2, { isConsentEnforced: true, isOptIn: true })
        );
        await tick();
      });
    },
    setMeeting: (next: ReturnType<typeof makeMeeting>) => {
      currentMeeting = next;
    },
  };
}

describe('recording notices while away', () => {
  it('opens in the host above the window while away, and Stay answers it', async () => {
    const user = userEvent.setup();
    const away = mountConsentAway();
    try {
      await goModule(user, 'Go meetings');
      await joinAs(user);
      expect(away.localMicOn()).toBe(true);

      await goModule(user, 'Go home');
      const win = await meetingWindow();
      expect(within(win).getByRole('button', { name: 'Mute microphone' })).toBeTruthy();

      await away.liveRecording('rec-away-1');
      const dialog = await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);
      expect(within(dialog).getByText('This meeting is being recorded')).toBeTruthy();
      const host = dialog.closest('[data-call-overlay]');
      expect(host).not.toBeNull();
      expect((host as HTMLElement).className).toContain('z-[70]');
      expect(away.localMicOn()).toBe(true);
      expect(within(win).getByRole('button', { name: 'Mute microphone' })).toBeTruthy();

      await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
      await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')), POLL_WAIT);
      expect(away.localMicOn()).toBe(true);
      expect(away.consentCalls.map((c) => c.decision)).toContain('stay');
    } finally {
      away.stop();
    }
  }, 25000);

  it('keeps an open notice open when navigating away, and Leave ends the meeting', async () => {
    const user = userEvent.setup();
    const away = mountConsentAway();
    try {
      await goModule(user, 'Go meetings');
      await joinAs(user);
      await away.liveRecording('rec-open-1');
      await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);

      await goModule(user, 'Go home');
      await meetingWindow();
      const dialog = screen.getByRole('alertdialog');
      expect(within(dialog).getByText('This meeting is being recorded')).toBeTruthy();
      expect(dialog.closest('[data-call-overlay]')).not.toBeNull();
      expect(away.consentCalls).toHaveLength(0);

      // Going back and forth does not lose or answer the open notice.
      await goModule(user, 'Go meetings');
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      await goModule(user, 'Go home');
      await meetingWindow();
      const stillThere = screen.getByRole('alertdialog');
      expect(stillThere.closest('[data-call-overlay]')).not.toBeNull();
      expect(away.consentCalls).toHaveLength(0);

      await user.click(within(stillThere).getByRole('button', { name: 'Leave' }));
      await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')), POLL_WAIT);
      await waitFor(() => expectAbsent(screen.queryByRole('region', { name: 'Meeting window' })), POLL_WAIT);
      expect(away.sessions[0].leaveCalls).toBeGreaterThan(0);
    } finally {
      away.stop();
    }
  }, 25000);

  it('asks at the notice before connecting when joining a recording, and Stay connects', async () => {
    const user = userEvent.setup();
    const away = mountConsentAway();
    try {
      away.enforceRecording('rec-join-1');
      await goModule(user, 'Go meetings');
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      const dialog = await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);
      expect(within(dialog).getByText('This meeting is being recorded')).toBeTruthy();
      // Who is joining stays disconnected with devices off until Stay.
      expect(away.sessions).toHaveLength(0);

      await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
      await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')), POLL_WAIT);
      await waitFor(() => expect(away.sessions).toHaveLength(1), POLL_WAIT);
      expect(away.localMicOn()).toBe(true);
      expect(away.consentCalls.map((c) => c.decision)).toContain('stay');
    } finally {
      away.stop();
    }
  }, 25000);

  it('follows fullscreen changes while away for a recording notice', async () => {
    const user = userEvent.setup();
    const away = mountConsentAway();
    const fsHost = document.createElement('div');
    fsHost.setAttribute('data-testid', 'fs-host');
    document.body.appendChild(fsHost);
    const fsVideo = document.createElement('video');
    document.body.appendChild(fsVideo);
    let fullscreenElement: HTMLElement | null = null;
    let exitCalls = 0;
    const originalExit = document.exitFullscreen;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => fullscreenElement,
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      value: () => {
        exitCalls += 1;
        return Promise.resolve();
      },
    });
    const dispatchFullscreenChange = async () => {
      await act(async () => {
        document.dispatchEvent(new Event('fullscreenchange'));
      });
    };
    try {
      await goModule(user, 'Go meetings');
      await joinAs(user);

      await goModule(user, 'Go home');
      await meetingWindow();

      // A fullscreen video with no notice open stays in fullscreen.
      fullscreenElement = fsVideo;
      await dispatchFullscreenChange();
      expect(exitCalls).toBe(0);

      // Another element goes fullscreen after this meeting is already away.
      fullscreenElement = fsHost;
      await dispatchFullscreenChange();

      await away.liveRecording('rec-fs-1');
      const dialog = await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);
      expect(fsHost.contains(dialog)).toBe(true);

      // A fullscreen video while a notice is open is exited so the notice is visible.
      fullscreenElement = fsVideo;
      await dispatchFullscreenChange();
      expect(exitCalls).toBe(1);

      fullscreenElement = null;
      await dispatchFullscreenChange();
      await waitFor(() => {
        const host = document.querySelector('[data-call-overlay]');
        expect(host).not.toBeNull();
        expect(host?.contains(screen.getByRole('alertdialog'))).toBe(true);
        expect((host as HTMLElement).className).toContain('z-[70]');
      }, POLL_WAIT);

      await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Stay' }));
      await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')), POLL_WAIT);
    } finally {
      fullscreenElement = null;
      await dispatchFullscreenChange().catch(() => {});
      delete (document as unknown as Record<string, unknown>).fullscreenElement;
      if (originalExit) {
        Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: originalExit });
      } else {
        delete (document as unknown as Record<string, unknown>).exitFullscreen;
      }
      fsVideo.remove();
      fsHost.remove();
      away.stop();
    }
  }, 25000);
});
