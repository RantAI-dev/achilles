import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Toaster } from 'sonner';
import React from 'react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { ApiError } from '../../../api/errors';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { DemoStore } from '../../../demo/store';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingControlBar } from '../MeetingControlBar';
import { MeetingStage } from '../MeetingStage';
import { RecordingIndicator } from '../RecordingIndicator';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  formatRecordingStartError,
  recordRecordingChange,
  resetRecordingConsent,
  type EffectiveActiveRecording,
} from '../state/recordingState';
import type { MeetingPanel } from '../MeetingSidePanel';
import type { MeetingSessionState } from '../state/useMeetingSession';
import { useMeetingRecording } from '../state/useMeetingRecording';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  JORDAN_ID,
  createMeetingViaApi,
  dataSourceForUser,
  expectEveryButtonNamed,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  stubMatchMedia,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

const T1 = '2026-12-14T10:00:00.000Z';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

function makeSnapshot(screenSharing = false): MediaSessionSnapshot {
  return {
    connection: 'connected',
    participants: [
      {
        identity: 'id-local',
        userId: ALEX_ID,
        isLocal: true,
        micOn: true,
        cameraOn: true,
        screenSharing,
        isSpeaking: false,
        handRaised: false,
      },
      {
        identity: 'id-peer',
        userId: JORDAN_ID,
        isLocal: false,
        micOn: true,
        cameraOn: false,
        screenSharing: false,
        isSpeaking: false,
        handRaised: false,
      },
    ],
    reactions: [],
    mutedByHost: false,
    disconnectReason: null,
    isRecording: false,
    reconnectEpoch: 0,
  };
}

function makeSession(): MediaSession {
  return {
    getSnapshot: () => makeSnapshot(),
    subscribe: () => () => {},
    attach: () => () => {},
    leave: () => Promise.resolve(),
    setMicrophone: () => Promise.resolve(),
    setCamera: () => Promise.resolve(),
    setScreenShare: () => Promise.resolve(),
    setHandRaised: () => Promise.resolve(),
    sendReaction: () => Promise.resolve(),
    listDevices: () => Promise.resolve([]),
    getActiveDevice: () => 'mic-1',
    switchDevice: () => Promise.resolve(),
  } as unknown as MediaSession;
}

function makeMeeting(overrides: Record<string, unknown> = {}): MeetingDetail {
  return {
    id: 'meeting-1',
    kind: 'instant',
    status: 'live',
    title: 'Weekly Sync',
    hostId: ALEX_ID,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: T1,
    endedAt: null,
    endReason: null,
    createdAt: T1,
    updatedAt: T1,
    scheduleState: null,
    expiresAt: null,
    participants: [
      { userId: ALEX_ID, role: 'host', admissionState: 'admitted', presenceState: 'connected', invitedAt: T1 },
      { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', presenceState: 'connected', invitedAt: T1 },
    ],
    activeRecording: null,
    ...overrides,
  } as unknown as MeetingDetail;
}

function connectedState(overrides: Partial<MeetingSessionState> = {}): MeetingSessionState {
  return {
    phase: 'connected',
    session: makeSession(),
    snapshot: makeSnapshot(),
    errorMessage: null,
    join: () => Promise.resolve(),
    leave: () => Promise.resolve(),
    resetPhase: () => {},
    ...overrides,
  };
}

interface BarRenderOptions {
  meeting?: MeetingDetail;
  sessionState?: MeetingSessionState;
  isHost?: boolean;
  canRecord?: boolean;
  recordingActive?: boolean;
  recordingStatus?: EffectiveActiveRecording['status'];
  recordingFinishing?: boolean;
  recordingStarting?: boolean;
  recordingStopping?: boolean;
  panel?: MeetingPanel | null;
}

function renderBar(opts: BarRenderOptions = {}) {
  const calls = { start: 0, stop: 0, panels: [] as Array<MeetingPanel | null> };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
          <MeetingControlBar
            meeting={opts.meeting ?? makeMeeting()}
            sessionState={opts.sessionState ?? connectedState()}
            isHost={opts.isHost ?? true}
            panel={opts.panel ?? null}
            onPanelChange={(next) => calls.panels.push(next)}
            canRecord={opts.canRecord ?? true}
            recordingActive={opts.recordingActive ?? false}
            recordingStatus={opts.recordingStatus ?? null}
            recordingFinishing={opts.recordingFinishing ?? false}
            recordingStarting={opts.recordingStarting ?? false}
            recordingStopping={opts.recordingStopping ?? false}
            onStartRecording={() => {
              calls.start += 1;
            }}
            onStopRecording={() => {
              calls.stop += 1;
            }}
          />
        </AchillesProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  const barEl = document.querySelector<HTMLElement>('[data-controls]');
  if (!barEl) throw new Error('the control bar is not rendered');
  return { calls, view, barEl };
}

describe('host Record and Stop control (wide bar)', () => {
  it('shows Start recording to the host of a live non-call meeting and calls the handler on click', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const { calls, barEl } = renderBar();
      const start = within(barEl).getByRole('button', { name: 'Start recording' });
      await user.click(start);
      expect(calls.start).toBe(1);
      expectAbsent(within(barEl).queryByRole('button', { name: 'Stop recording' }));
      expectEveryButtonNamed(barEl);
    } finally {
      restore();
    }
  });

  it('shows Stop recording while active, and Stopping (disabled) while stopping', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const active = renderBar({ recordingActive: true, recordingStatus: 'recording' });
      await user.click(within(active.barEl).getByRole('button', { name: 'Stop recording' }));
      expect(active.calls.stop).toBe(1);
      expectAbsent(within(active.barEl).queryByRole('button', { name: 'Start recording' }));
      active.view.unmount();

      const stopping = renderBar({
        recordingActive: true,
        recordingStatus: 'stopping',
        recordingStopping: true,
      });
      const stopBtn = within(stopping.barEl).getByRole('button', { name: 'Stopping recording' });
      expect((stopBtn as HTMLButtonElement).disabled).toBe(true);
      expect(stopBtn.textContent).toContain('Stopping...');
      stopping.view.unmount();
    } finally {
      restore();
    }
  });

  it('shows a disabled Saving recording control in place of Start while finishing, with no Stop', () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const saving = renderBar({ recordingFinishing: true });
      const btn = within(saving.barEl).getByRole('button', { name: 'Saving recording…' });
      expect((btn as HTMLButtonElement).disabled).toBe(true);
      expect(btn.textContent).toContain('Saving recording…');
      expectAbsent(within(saving.barEl).queryByRole('button', { name: 'Start recording' }));
      expectAbsent(within(saving.barEl).queryByRole('button', { name: 'Stop recording' }));
      expectEveryButtonNamed(saving.barEl);
      saving.view.unmount();
    } finally {
      restore();
    }
  });

  it('hides Record for non-hosts, calls, and idle meetings; Stop survives capability-off while active', () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const nonHost = renderBar({ isHost: false });
      expectAbsent(within(nonHost.barEl).queryByRole('button', { name: 'Start recording' }));
      nonHost.view.unmount();

      const attendeeSaving = renderBar({ isHost: false, recordingFinishing: true });
      expectAbsent(within(attendeeSaving.barEl).queryByRole('button', { name: 'Saving recording…' }));
      attendeeSaving.view.unmount();

      const call = renderBar({ meeting: makeMeeting({ kind: 'call' }), recordingActive: true, recordingStatus: 'recording' });
      expectAbsent(within(call.barEl).queryByRole('button', { name: 'Start recording' }));
      expectAbsent(within(call.barEl).queryByRole('button', { name: 'Stop recording' }));
      call.view.unmount();

      const idle = renderBar({ meeting: makeMeeting({ status: 'idle' }) });
      expectAbsent(within(idle.barEl).queryByRole('button', { name: 'Start recording' }));
      idle.view.unmount();

      const capabilityOff = renderBar({ canRecord: false });
      expectAbsent(within(capabilityOff.barEl).queryByRole('button', { name: 'Start recording' }));
      capabilityOff.view.unmount();

      const capabilityOffActive = renderBar({
        canRecord: false,
        recordingActive: true,
        recordingStatus: 'starting',
      });
      expect(within(capabilityOffActive.barEl).getByRole('button', { name: 'Stop recording' })).toBeTruthy();
      capabilityOffActive.view.unmount();
    } finally {
      restore();
    }
  });

  it('hides Record before connecting', () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const preJoin = renderBar({
        sessionState: connectedState({ phase: 'idle', session: null, snapshot: null }),
        meeting: makeMeeting({ status: 'idle' }),
      });
      expectAbsent(within(preJoin.barEl).queryByRole('button', { name: 'Start recording' }));
      preJoin.view.unmount();
    } finally {
      restore();
    }
  });
});

describe('host Record and Stop control (narrow bar, More menu)', () => {
  it('puts Record in More below 640 px and calls the handler from the menu item', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': false, '(min-width: 1024px)': false });
    try {
      const user = userEvent.setup();
      const { calls, barEl } = renderBar();
      expectAbsent(within(barEl).queryByRole('button', { name: 'Start recording' }));
      await user.click(within(barEl).getByRole('button', { name: 'More' }));
      const item = await screen.findByRole('menuitem', { name: 'Record' });
      fireEvent.click(item);
      expect(calls.start).toBe(1);
    } finally {
      restore();
    }
  });

  it('puts Stop recording in More while active, Stopping... and disabled while stopping', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': false, '(min-width: 1024px)': false });
    try {
      const user = userEvent.setup();
      const active = renderBar({ recordingActive: true, recordingStatus: 'recording' });
      await user.click(within(active.barEl).getByRole('button', { name: 'More' }));
      const stopItem = await screen.findByRole('menuitem', { name: 'Stop recording' });
      fireEvent.click(stopItem);
      expect(active.calls.stop).toBe(1);
      active.view.unmount();

      const stopping = renderBar({
        recordingActive: true,
        recordingStatus: 'stopping',
        recordingStopping: true,
      });
      await user.click(within(stopping.barEl).getByRole('button', { name: 'More' }));
      const stoppingItem = await screen.findByRole('menuitem', { name: 'Stopping...' });
      expect(stoppingItem.getAttribute('aria-disabled')).toBe('true');
      stopping.view.unmount();
    } finally {
      restore();
    }
  });

  it('puts a disabled Saving recording item in More while finishing, and Record again when not', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': false, '(min-width: 1024px)': false });
    try {
      const user = userEvent.setup();
      const finishing = renderBar({ recordingFinishing: true });
      await user.click(within(finishing.barEl).getByRole('button', { name: 'More' }));
      const item = await screen.findByRole('menuitem', { name: 'Saving recording…' });
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expectAbsent(screen.queryByRole('menuitem', { name: 'Record' }));
      expectAbsent(screen.queryByRole('menuitem', { name: 'Stop recording' }));
      finishing.view.unmount();

      const after = renderBar();
      await user.click(within(after.barEl).getByRole('button', { name: 'More' }));
      expect(await screen.findByRole('menuitem', { name: 'Record' })).toBeTruthy();
      after.view.unmount();
    } finally {
      restore();
    }
  }, 15000);

  it('narrow More: Stop recording is destructive while active, and Record is disabled as Starting... while starting', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': false, '(min-width: 1024px)': false });
    try {
      const user = userEvent.setup();
      const active = renderBar({ recordingActive: true, recordingStatus: 'recording' });
      await user.click(within(active.barEl).getByRole('button', { name: 'More' }));
      const stopItem = await screen.findByRole('menuitem', { name: 'Stop recording' });
      expect(stopItem.className).toContain('text-destructive');
      expect(stopItem.getAttribute('aria-disabled')).not.toBe('true');
      active.view.unmount();

      const starting = renderBar({ recordingStarting: true });
      await user.click(within(starting.barEl).getByRole('button', { name: 'More' }));
      const startItem = await screen.findByRole('menuitem', { name: 'Starting...' });
      expect(startItem.getAttribute('aria-disabled')).toBe('true');
      starting.view.unmount();
    } finally {
      restore();
    }
  }, 15000);
});

describe('Recordings panel toggle', () => {
  it('shows the Recordings button for non-calls and toggles the recordings panel', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const { calls, barEl } = renderBar();
      const toggle = within(barEl).getByRole('button', { name: 'Recordings' });
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(toggle.getAttribute('data-meeting-panel-button')).toBe('recordings');
      await user.click(toggle);
      expect(calls.panels).toEqual(['recordings']);
      expectEveryButtonNamed(barEl);
    } finally {
      restore();
    }
  });

  it('hides the Recordings button on calls', () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    try {
      const call = renderBar({ meeting: makeMeeting({ kind: 'call' }) });
      expectAbsent(within(call.barEl).queryByRole('button', { name: 'Recordings' }));
      call.view.unmount();
    } finally {
      restore();
    }
  });
});

function effective(overrides: Partial<EffectiveActiveRecording>): EffectiveActiveRecording {
  return {
    isActive: true,
    recordingId: 'rec-1',
    status: 'recording',
    startedAt: new Date(Date.now() - 90_000).toISOString(),
    activeRecording: null,
    finishing: false,
    ...overrides,
  };
}

describe('REC indicator', () => {
  it('shows REC with a running clock from starting onward, without a live region', () => {
    const rec = render(<RecordingIndicator recording={effective({ status: 'starting' })} />);
    const badge = screen.getByLabelText('Recording in progress');
    expect(badge.textContent).toContain('REC');
    expect(badge.textContent).toContain('01:30');
    expect(badge.getAttribute('role')).toBe('img');
    expect(badge.getAttribute('aria-live')).toBeNull();
    expect(badge.querySelector('.animate-pulse')).toBeTruthy();
    rec.unmount();
  });

  it('rolls into hours and names the stopping state', () => {
    const startedAt = new Date(Date.now() - (3600 + 5 * 60 + 12) * 1000).toISOString();
    const hours = render(<RecordingIndicator recording={effective({ startedAt })} />);
    expect(screen.getByLabelText('Recording in progress').textContent).toContain('1:05:12');
    hours.unmount();

    const stopping = render(
      <RecordingIndicator recording={effective({ status: 'stopping', startedAt: new Date(Date.now() - 30_000).toISOString() })} />
    );
    const badge = screen.getByLabelText('Recording stopping');
    expect(badge.textContent).toContain('Stopping');
    expectAbsent(badge.querySelector('.animate-pulse'));
    stopping.unmount();
  });

  it('ticks every second from the server startedAt, so a late joiner is already correct', async () => {
    const startedAt = new Date(Date.now() - 90_200).toISOString();
    render(<RecordingIndicator recording={effective({ startedAt })} />);
    const badge = screen.getByLabelText('Recording in progress');
    expect(badge.textContent).toContain('01:30');
    await waitFor(() => expect(badge.textContent).toContain('01:31'), { timeout: 4000 });
  }, 10000);

  it('renders inside the fullscreen stage box beside the Sharing screen pill', async () => {
    const startedAt = new Date(Date.now() - 65_800).toISOString();
    function StageHarness() {
      const { getUserById } = useAchilles();
      return (
        <div data-stage-box="">
          <MeetingStage
            meeting={makeMeeting()}
            sessionState={connectedState({ snapshot: makeSnapshot(true), session: makeSession() })}
            canViewLinkedAsset={false}
            onOpenAsset={() => {}}
            getUserById={getUserById}
            view={{ mode: 'auto', pinnedIdentity: null, hideSelf: false }}
            onViewChange={() => {}}
            effectiveRecording={effective({ startedAt })}
          />
        </div>
      );
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <StageHarness />
          </AchillesProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    const stageBox = document.querySelector<HTMLElement>('[data-stage-box]');
    if (!stageBox) throw new Error('no stage box');
    const badge = await within(stageBox).findByLabelText('Recording in progress');
    expect(badge.textContent).toContain('01:05');
    expect(within(stageBox).getByText('Sharing screen')).toBeTruthy();
  });

  it('puts REC and the meeting doc in a row above the tiles, clear of their corner badges', async () => {
    function StageHarness() {
      const { getUserById } = useAchilles();
      return (
        <MeetingStage
          meeting={makeMeeting()}
          sessionState={connectedState({ snapshot: makeSnapshot(true), session: makeSession() })}
          linkedAsset={{ id: 'doc-1', title: 'Sprint notes' }}
          canViewLinkedAsset
          onOpenAsset={() => {}}
          getUserById={getUserById}
          view={{ mode: 'auto', pinnedIdentity: null, hideSelf: false }}
          onViewChange={() => {}}
          effectiveRecording={effective({ startedAt: new Date().toISOString() })}
        />
      );
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <StageHarness />
          </AchillesProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );
    const pill = await screen.findByRole('button', { name: 'Sprint notes' });
    const badge = screen.getByLabelText('Recording in progress');
    const row = pill.closest('[data-stage-status]');
    expect(row !== null && row.contains(badge)).toBe(true);
    expect(screen.getByRole('region', { name: 'Stage' }).contains(row)).toBe(false);
  });
});

describe('refused start and unexpected end toasts', () => {
  it('a refused start (storage limit) toasts the reason and changes nothing else', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const created = await createMeetingViaApi(demo, ALEX_ID, {
      title: 'Refused Start',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    render(<Toaster />);
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Refused Start' })).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    const start = await screen.findByRole('button', { name: 'Start recording' }, { timeout: 15000 });

    // The org quota is spent, so the demo door refuses the start with its plain-word reason.
    store.meetings.orgRecordingQuotaBytes = 0;
    await user.click(start);

    expect(await screen.findByText('Could not start recording')).toBeTruthy();
    expect(screen.getByText(/recording storage limit/i)).toBeTruthy();
    // Nothing else changed: still connected, still offered Record, no Stop appeared.
    expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start recording' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Stop recording' }));
  }, 30000);

  it('503 recording_busy with Retry-After: 60 toasts a plain message and leaves meeting state unchanged', async () => {
    const store = new DemoStore();
    const demo = createDemoRuntime(store);
    const otherMeeting = await createMeetingViaApi(demo, ALEX_ID, {
      title: 'Other Active Recording',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    demo.fetch.setActingUser(ALEX_ID);
    await demo.fetch(`/v1/meetings/${otherMeeting.id}/join`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const otherStart = await demo.fetch(`/v1/meetings/${otherMeeting.id}/recordings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(otherStart.status).toBe(201);

    const created = await createMeetingViaApi(demo, ALEX_ID, {
      title: 'Busy Start',
      kind: 'instant',
      participantIds: [JORDAN_ID],
    });
    setActiveMeetingId(created.id);
    render(<Toaster />);
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Busy Start' })).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT)).toBeTruthy();
    const start = await screen.findByRole('button', { name: 'Start recording' }, { timeout: 15000 });
    await user.click(start);

    expect(await screen.findByText('Could not start recording')).toBeTruthy();
    expect(
      screen.getByText('Another meeting is being recorded right now. Try again in about a minute.')
    ).toBeTruthy();
    // Meeting state stays unchanged: still connected, Record still offered, Stop absent.
    expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start recording' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Stop recording' }));

    // Also verify retryAfter formatting variants and fallback.
    expect(
      formatRecordingStartError(
        new ApiError({ status: 503, code: 'recording_busy', message: 'Busy.', retryAfterSeconds: 20 })
      )
    ).toBe('Another meeting is being recorded right now. Try again in 20 seconds.');
    expect(
      formatRecordingStartError(
        new ApiError({ status: 503, code: 'recording_busy', message: 'Busy.', retryAfterSeconds: 180 })
      )
    ).toBe('Another meeting is being recorded right now. Try again in about 3 minutes.');
    expect(
      formatRecordingStartError(
        new ApiError({ status: 503, code: 'recording_busy', message: 'Fallback server message.' })
      )
    ).toBe('Fallback server message.');
  }, 30000);

  it('the host hears plain-word unexpected ends (egress_lost, max_duration, start_failed) exactly once each', async () => {
    resetRecordingConsent();
    const notices: string[] = [];
    const transport: Transport = {
      async request() {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      },
    };
    const fakeWs = createFakeBrowserWs();
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: {
        auth: transport,
        forFeature: () => transport,
        external: () => async () => new Response(new Uint8Array([1]), { status: 200 }),
      },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Probe() {
      const recording = useMeetingRecording({
        meeting: makeMeeting(),
        snapshot: null,
        isHost: true,
        onUnexpectedEnd: (message) => notices.push(message),
      });
      void recording;
      return <MeetingRosterSync />;
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    const socketPromise = fakeWs.connectAndOpen();
    const receive = async (frame: unknown) => {
      const sock = await socketPromise;
      await act(async () => {
        sock.receive(frame);
        await tick();
      });
    };
    const failedFrame = (id: string, recordingId: string, endReason: string, updatedAt: string, startedAt: string) => ({
      type: 'event',
      event: {
        id,
        type: 'meeting.recording_changed',
        occurredAt: updatedAt,
        tenantId: 'org-1',
        data: {
          meetingId: 'meeting-1',
          recordingId,
          sessionNumber: 1,
          status: 'failed',
          startedBy: ALEX_ID,
          startedAt,
          endedAt: updatedAt,
          endReason,
          updatedAt,
        },
      },
    });

    await receive(failedFrame('ev-1', 'rec-lost', 'egress_lost', '2026-12-14T10:05:00.000Z', T1));
    await waitFor(() => expect(notices).toHaveLength(1));
    expect(notices[0]).toContain('recorder left the meeting');

    await receive(failedFrame('ev-2', 'rec-lost', 'egress_lost', '2026-12-14T10:05:00.000Z', T1));
    expect(notices).toHaveLength(1);

    await receive(failedFrame('ev-3', 'rec-max', 'max_duration', '2026-12-14T11:05:00.000Z', '2026-12-14T10:05:00.000Z'));
    await waitFor(() => expect(notices).toHaveLength(2));
    expect(notices[1]).toContain('maximum recording duration');

    // A recorder that never started is not a recorder that left the meeting.
    await receive(failedFrame('ev-4', 'rec-start', 'start_failed', '2026-12-14T12:05:00.000Z', '2026-12-14T12:00:00.000Z'));
    await waitFor(() => expect(notices).toHaveLength(3));
    expect(notices[2]).toContain('could not start');
    expect(notices[2]).not.toContain('left the meeting');

    resetRecordingConsent();
    fakeWs.ws.disconnect();
  }, 15000);
});

describe('REC mark after stop while the LiveKit flag lags', () => {
  it('hides the mark on a terminal frame even though the snapshot still says isRecording', async () => {
    resetRecordingConsent();
    const transport: Transport = {
      async request() {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      },
    };
    const fakeWs = createFakeBrowserWs();
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: {
        auth: transport,
        forFeature: () => transport,
        external: () => async () => new Response(new Uint8Array([1]), { status: 200 }),
      },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Stable identities: the probe re-renders from recording-state notifications only,
    // so the detail-fetch stamp stays unset and only the terminal frame can hide the mark.
    const meeting = makeMeeting();
    const snapshot: MediaSessionSnapshot = { ...makeSnapshot(), isRecording: true };

    function Probe() {
      const recording = useMeetingRecording({ meeting, snapshot, isHost: true });
      return <RecordingIndicator recording={recording.effectiveRecording} />;
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Probe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    // The LiveKit fallback shows the mark before any server entry exists.
    expect(screen.getByLabelText('Recording in progress')).toBeTruthy();

    act(() => {
      recordRecordingChange(0, {
        meetingId: 'meeting-1',
        recordingId: 'rec-1',
        sessionNumber: 1,
        status: 'processing',
        startedBy: ALEX_ID,
        startedAt: T1,
        endedAt: '2026-12-14T10:01:00.000Z',
        endReason: 'host_stopped',
        updatedAt: '2026-12-14T10:01:00.000Z',
      });
    });

    await waitFor(() => expectAbsent(screen.queryByLabelText('Recording in progress')));
    expectAbsent(screen.queryByLabelText('Recording stopping'));

    resetRecordingConsent();
    fakeWs.ws.disconnect();
  }, 15000);

  it('shows Saving recording in the bar during the lag and Start again when the flag drops', async () => {
    resetRecordingConsent();
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    const transport: Transport = {
      async request() {
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found.' });
      },
    };
    const fakeWs = createFakeBrowserWs();
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: {
        auth: transport,
        forFeature: () => transport,
        external: () => async () => new Response(new Uint8Array([1]), { status: 200 }),
      },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const meeting = makeMeeting();
    const savingSnapshot: MediaSessionSnapshot = { ...makeSnapshot(), isRecording: true };
    const droppedSnapshot: MediaSessionSnapshot = { ...makeSnapshot(), isRecording: false };

    function Probe({ snapshot }: { snapshot: MediaSessionSnapshot }) {
      const recording = useMeetingRecording({ meeting, snapshot, isHost: true });
      return (
        <>
          <RecordingIndicator recording={recording.effectiveRecording} />
          <MeetingControlBar
            meeting={meeting}
            sessionState={connectedState()}
            isHost
            canRecord
            recordingActive={recording.effectiveRecording.isActive}
            recordingFinishing={recording.effectiveRecording.finishing}
            recordingStatus={recording.effectiveRecording.status}
            recordingStarting={recording.isStarting}
            recordingStopping={recording.isStopping}
            onStartRecording={() => {}}
            onStopRecording={() => {}}
          />
        </>
      );
    }

    function Tree({ snapshot }: { snapshot: MediaSessionSnapshot }) {
      return (
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={API_ONLY} capabilities={['meetings']}>
              <TooltipProvider>
                <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
                  <Probe snapshot={snapshot} />
                </AchillesProvider>
              </TooltipProvider>
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );
    }

    try {
      const view = render(<Tree snapshot={savingSnapshot} />);
      expect(screen.getByLabelText('Recording in progress')).toBeTruthy();

      act(() => {
        recordRecordingChange(0, {
          meetingId: 'meeting-1',
          recordingId: 'rec-1',
          sessionNumber: 1,
          status: 'processing',
          startedBy: ALEX_ID,
          startedAt: T1,
          endedAt: '2026-12-14T10:01:00.000Z',
          endReason: 'host_stopped',
          updatedAt: '2026-12-14T10:01:00.000Z',
        });
      });

      await waitFor(() => expectAbsent(screen.queryByLabelText('Recording in progress')));
      const savingBtn = screen.getByRole('button', { name: 'Saving recording…' });
      expect((savingBtn as HTMLButtonElement).disabled).toBe(true);
      expectAbsent(screen.queryByRole('button', { name: 'Start recording' }));
      expectAbsent(screen.queryByRole('button', { name: 'Stop recording' }));

      view.rerender(<Tree snapshot={droppedSnapshot} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Start recording' })).toBeTruthy());
      expectAbsent(screen.queryByRole('button', { name: 'Saving recording…' }));
      view.unmount();
    } finally {
      restore();
    }

    resetRecordingConsent();
    fakeWs.ws.disconnect();
  }, 15000);
});
