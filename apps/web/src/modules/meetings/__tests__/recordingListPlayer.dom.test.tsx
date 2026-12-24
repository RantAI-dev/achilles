import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useState } from 'react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { createAppRuntime } from '../../../api/runtime';
import { createDemoRuntime } from '../../../demo';
import { expectAbsent } from '../../../test/expectAbsent';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider, useAccess } from '../../../api/AccessProvider';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MeetingRecordingResponse } from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { PortalContainerContext } from '../../../components/ui/portalContainer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { MeetingControlBar } from '../MeetingControlBar';
import { MeetingRecordingsPanel } from '../MeetingRecordingsPanel';
import { MeetingSidePanel, MeetingSidePanelDrawer } from '../MeetingSidePanel';
import { MeetingStage } from '../MeetingStage';
import { DEFAULT_STAGE_VIEW } from '../stage/stageLayout';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import type { MeetingSessionState, MeetingSessionPhase } from '../state/useMeetingSession';
import {
  ALEX_ID,
  ALEX_NAME,
  JORDAN_ID,
  dataSourceForUser,
  expectEveryButtonNamed,
  setupMeetingPageEnvironment,
  stubMatchMedia,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';
import {
  MEETING_ID,
  T1,
  captureAnchorClicks,
  createFakeRuntime,
  createFakeServer,
  findVideo,
  gateNextResolve,
  StageBox,
  makeRecording,
  renderWithProviders,
  rowContaining,
  stubObjectUrls,
  stubVideo,
  type FakeRecordingServer,
  type ToastCall,
} from './recordingListPlayerHarness';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);


describe('recordings list', () => {
  it('renders processing, ready and failed rows with duration, size, failure reason, viewer-zone date, and Load more paging', async () => {
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-ready' }),
        makeRecording({
          id: 'rec-failed',
          status: 'failed',
          endReason: 'egress_lost',
          durationSeconds: null,
          sizeBytes: null,
          createdAt: '2026-12-14T16:00:00.000Z',
          updatedAt: '2026-12-14T16:00:00.000Z',
        }),
        makeRecording({
          id: 'rec-processing',
          status: 'processing',
          endReason: null,
          durationSeconds: null,
          sizeBytes: null,
          createdAt: '2026-12-14T17:00:00.000Z',
          updatedAt: '2026-12-14T17:00:00.000Z',
        }),
        makeRecording({
          id: 'rec-ready-2',
          durationSeconds: 6,
          sizeBytes: 39_874,
          createdAt: '2026-12-13T15:00:00.000Z',
          updatedAt: '2026-12-13T15:00:00.000Z',
        }),
      ],
      3
    );
    const user = userEvent.setup();
    renderWithProviders({ server, zone: 'America/New_York' });

    expect(await screen.findByText('Processing...')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText(/recorder left the meeting/)).toBeTruthy();
    expect(screen.getByText(/42:04/)).toBeTruthy();
    expect(screen.getByText(/380 MB/)).toBeTruthy();

    const expectedZoneDate = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'America/New_York',
    }).format(new Date('2026-12-14T15:00:00.000Z'));
    const utcDate = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date('2026-12-14T15:00:00.000Z'));
    expect(screen.getByText(expectedZoneDate)).toBeTruthy();
    if (utcDate !== expectedZoneDate) {
      expectAbsent(screen.queryByText(utcDate));
    }

    await user.click(screen.getByRole('button', { name: 'Load more' }));
    const olderDate = new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'America/New_York',
    }).format(new Date('2026-12-13T15:00:00.000Z'));
    expect(await screen.findByText(olderDate)).toBeTruthy();
    expect(screen.getByText(/0:06/)).toBeTruthy();
    expect(screen.getByText(/39 KB/)).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Load more' }));
  }, 15000);

  it('shows the empty state when the meeting has no recordings', async () => {
    renderWithProviders({ server: createFakeServer([]) });
    expect(await screen.findByText('No recordings yet.')).toBeTruthy();
  });

  it('renders in the Recordings side panel and drawer with its title and close label', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-panel' })]);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const runtime = createFakeRuntime(server);
    const recordingsNode = (
      <MeetingRecordingsPanel meetingId={MEETING_ID} isHost={false} viewerZone="UTC" showToast={() => {}} />
    );
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingSidePanel
                panel="recordings"
                onClose={() => {}}
                participants={null}
                notes={null}
                chat={null}
                recordings={recordingsNode}
              />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByRole('heading', { name: 'Recordings' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close recordings' })).toBeTruthy();
    expect(screen.getByText(/42:04/)).toBeTruthy();
    view.unmount();

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingSidePanelDrawer
                panel="recordings"
                onClose={() => {}}
                participants={null}
                notes={null}
                chat={null}
                recordings={recordingsNode}
              />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    expect(await screen.findByText(/42:04/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close recordings' })).toBeTruthy();
  }, 15000);
});

function makeStageMeeting(overrides: Record<string, unknown> = {}): MeetingDetail {
  return {
    id: MEETING_ID,
    kind: 'instant',
    status: 'idle',
    title: 'Weekly Sync',
    hostId: ALEX_ID,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: null,
    endedAt: null,
    endReason: null,
    createdAt: T1,
    updatedAt: T1,
    scheduleState: null,
    expiresAt: null,
    participants: [
      { userId: ALEX_ID, role: 'host', admissionState: 'admitted', presenceState: 'invited', invitedAt: T1 },
      { userId: JORDAN_ID, role: 'participant', admissionState: 'admitted', presenceState: 'invited', invitedAt: T1 },
    ],
    activeRecording: null,
    ...overrides,
  } as unknown as MeetingDetail;
}

function idleState(phase: MeetingSessionPhase): MeetingSessionState {
  return {
    phase,
    session: null,
    snapshot: null,
    errorMessage: null,
    join: () => Promise.resolve(),
    leave: () => Promise.resolve(),
    resetPhase: () => {},
  };
}

describe('recordings on ended, past and expired stage views', () => {
  async function renderStage(server: FakeRecordingServer, meeting: MeetingDetail, phase: MeetingSessionPhase) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const runtime = createFakeRuntime(server);
    function Harness() {
      const { getUserById } = useAchilles();
      return (
        <MeetingStage
          meeting={meeting}
          sessionState={idleState(phase)}
          canViewLinkedAsset={false}
          onOpenAsset={() => {}}
          getUserById={getUserById}
          view={DEFAULT_STAGE_VIEW}
          onViewChange={() => {}}
          effectiveRecording={null}
          recordingsSection={
            <div className="rounded-lg border border-border bg-card p-4 text-foreground">
              <h3>Recordings</h3>
              <MeetingRecordingsPanel meetingId={MEETING_ID} isHost viewerZone="UTC" showToast={() => {}} />
            </div>
          }
        />
      );
    }
    return render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings', 'meetings.host']}>
            <TooltipProvider>
              <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
                <StageBox>
                  <Harness />
                </StageBox>
              </AchillesProvider>
            </TooltipProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }

  it('shows the Recordings card on the ended view', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-ended' })]);
    const view = await renderStage(server, makeStageMeeting({ status: 'ended' }), 'idle');
    expect(await screen.findByText('This meeting has ended')).toBeTruthy();
    expect(await screen.findByText(/42:04/)).toBeTruthy();
    view.unmount();
  }, 15000);

  it('shows a stopping recording cleanly on the ended view while the recorder winds down', async () => {
    const server = createFakeServer([
      makeRecording({
        id: 'rec-stopping',
        status: 'stopping',
        endReason: 'meeting_ended',
        durationSeconds: null,
        sizeBytes: null,
      }),
    ]);
    const view = await renderStage(server, makeStageMeeting({ status: 'ended' }), 'idle');
    expect(await screen.findByText('This meeting has ended')).toBeTruthy();
    expect(await screen.findByText('Stopping...')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Play' }));
    expectAbsent(screen.queryByRole('button', { name: 'Download' }));
    expectAbsent(screen.queryByRole('button', { name: 'Delete' }));
    view.unmount();
  }, 15000);

  it('shows the Recordings card on the expired view', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-expired' })]);
    const view = await renderStage(
      server,
      makeStageMeeting({ scheduleState: 'expired', expiresAt: '2026-11-01T10:00:00.000Z' }),
      'idle'
    );
    expect(await screen.findByText('This meeting link has expired')).toBeTruthy();
    expect(await screen.findByText(/42:04/)).toBeTruthy();
    view.unmount();
  }, 15000);

  it('shows the Recordings card below the pre-join grid on a past (grace) meeting', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-grace' })]);
    const view = await renderStage(
      server,
      makeStageMeeting({ scheduleState: 'grace', expiresAt: '2027-01-01T10:00:00.000Z' }),
      'idle'
    );
    expect(await screen.findByText(ALEX_NAME)).toBeTruthy();
    expect(await screen.findByText(/42:04/)).toBeTruthy();
    view.unmount();
  }, 15000);
});

describe('recording player dialog', () => {
  it('plays with the native controls and renews an expiring link on seeking, preserving position, rate and paused state', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-play' })]);
    server.nextExpiresAt = new Date(Date.now() + 10_000).toISOString();
    const user = userEvent.setup();
    renderWithProviders({ server });

    await user.click(await screen.findByRole('button', { name: 'Play' }));
    const dialog = await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-play-1.mp4'));
    expect(video.getAttribute('crossorigin')).toBeNull();
    expect(video.hasAttribute('controls')).toBe(true);
    expect(server.downloadCalls).toEqual([{ recordingId: 'rec-play', disposition: 'inline' }]);
    expect(within(dialog).getByText(/42:04/)).toBeTruthy();

    const stub = stubVideo(video, { currentTime: 42, playbackRate: 1.5, paused: false });
    server.nextExpiresAt = new Date(Date.now() + 600_000).toISOString();
    fireEvent.seeking(video);

    await waitFor(() => expect(server.downloadCalls).toHaveLength(2));
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-play-2.mp4'));
    fireEvent.loadedMetadata(video);
    expect(stub.currentTime).toBe(42);
    expect(stub.playbackRate).toBe(1.5);
    expect(stub.playCalls).toBe(1);
  }, 15000);

  it('renews on a playback error and stops after two automatic tries, then Try again recovers', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-err' })]);
    const user = userEvent.setup();
    renderWithProviders({ server });

    await user.click(await screen.findByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-err-1.mp4'));
    stubVideo(video, { currentTime: 7, playbackRate: 2, paused: true });

    fireEvent.error(video);
    await waitFor(() => expect(server.downloadCalls).toHaveLength(2));
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-err-2.mp4'));
    fireEvent.loadedMetadata(video);

    fireEvent.error(video);
    await waitFor(() => expect(server.downloadCalls).toHaveLength(3));
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-err-3.mp4'));
    fireEvent.loadedMetadata(video);

    fireEvent.error(video);
    expect(await screen.findByText(/playback link expired/i)).toBeTruthy();
    expect(server.downloadCalls).toHaveLength(3);

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(server.downloadCalls).toHaveLength(4));
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-err-4.mp4'));
    await waitFor(() => expectAbsent(screen.queryByText(/playback link expired/i)));
  }, 20000);

  it('downloads from the player dialog with the attachment disposition', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-pdl' })]);
    const capture = captureAnchorClicks();
    const user = userEvent.setup();
    try {
      renderWithProviders({ server });
      await user.click(await screen.findByRole('button', { name: 'Play' }));
      const dialog = await screen.findByRole('dialog');
      await findVideo();
      await user.click(within(dialog).getByRole('button', { name: 'Download' }));
      await waitFor(() => expect(capture.clicked).toHaveLength(1));
      expect(capture.clicked[0].href).toContain('rec-pdl-');
      expect(capture.clicked[0].download).toBe('meeting-recording-rec-pdl.mp4');
      // Never the page that holds the meeting, even when the store would show the file.
      expect(capture.clicked[0].target).toBe('_blank');
      expect(server.downloadCalls.some((c) => c.disposition === 'attachment')).toBe(true);
    } finally {
      capture.restore();
    }
  }, 15000);

  it('reloads and revokes the previous URL only after the renewed src commits', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-swap' })]);
    server.useDemoUrls = true;
    server.nextExpiresAt = new Date(Date.now() + 10_000).toISOString();
    const urls = stubObjectUrls();
    const user = userEvent.setup();
    try {
      renderWithProviders({ server });
      await user.click(await screen.findByRole('button', { name: 'Play' }));
      const video = await findVideo();
      await waitFor(() => expect(video.getAttribute('src')).toBe(urls.created[0]));
      const firstSrc = urls.created[0];

      stubVideo(video, { currentTime: 12, playbackRate: 1, paused: true });
      const loadSrcs: Array<string | null> = [];
      const revokedAtLoad: number[] = [];
      (video as unknown as { load: () => void }).load = () => {
        loadSrcs.push(video.getAttribute('src'));
        revokedAtLoad.push(urls.revoked.length);
      };

      server.nextExpiresAt = new Date(Date.now() + 600_000).toISOString();
      fireEvent.seeking(video);

      await waitFor(() => expect(server.downloadCalls).toHaveLength(2));
      await waitFor(() => expect(urls.created).toHaveLength(2));
      const renewedSrc = urls.created[1];
      await waitFor(() => expect(video.getAttribute('src')).toBe(renewedSrc));
      await waitFor(() => expect(loadSrcs).toContain(renewedSrc));
      await waitFor(() => expect(urls.revoked).toEqual([firstSrc]));

      // The renewal load() ran against the new src already in the DOM, before the old URL was revoked.
      expect(loadSrcs.length).toBeGreaterThan(0);
      expect(loadSrcs.every((loadSrc) => loadSrc === renewedSrc)).toBe(true);
      expect(revokedAtLoad[0]).toBe(0);
    } finally {
      urls.restore();
    }
  }, 15000);

  it('surfaces a renewal failure, keeps the current src, and Try again recovers', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-renewfail' })]);
    const user = userEvent.setup();
    renderWithProviders({ server });

    await user.click(await screen.findByRole('button', { name: 'Play' }));
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-renewfail-1.mp4'));

    server.failNextInlineDownload = true;
    fireEvent.error(video);

    expect(await screen.findByText('Storage refused the download.')).toBeTruthy();
    expect(video.getAttribute('src')).toContain('rec-renewfail-1.mp4');

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(video.getAttribute('src')).not.toContain('rec-renewfail-1.mp4'));
    await waitFor(() => expectAbsent(screen.queryByText('Storage refused the download.')));
  }, 15000);

  it('aborts a renewal on close and revokes the URL it resolves to, without swapping src', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-close' })]);
    server.useDemoUrls = true;
    const urls = stubObjectUrls();
    const user = userEvent.setup();
    try {
      renderWithProviders({ server });
      await user.click(await screen.findByRole('button', { name: 'Play' }));
      const video = await findVideo();
      await waitFor(() => expect(video.getAttribute('src')).toBe(urls.created[0]));
      const firstSrc = urls.created[0];

      const release = gateNextResolve(server);
      fireEvent.error(video);
      await waitFor(() => expect(server.downloadCalls).toHaveLength(2));

      await user.keyboard('{Escape}');
      await waitFor(() => expectAbsent(screen.queryByRole('dialog')));

      release();
      await waitFor(() => expect(urls.created).toHaveLength(2));
      const lateSrc = urls.created[1];
      await waitFor(() => expect(urls.revoked).toContain(lateSrc));
      expect(urls.revoked).toContain(firstSrc);
      expectAbsent(document.querySelector('video'));
    } finally {
      urls.restore();
    }
  }, 15000);
});

describe('recording download and host delete', () => {
  it('downloads a ready recording from its row with disposition=attachment', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-dl' })]);
    const capture = captureAnchorClicks();
    const user = userEvent.setup();
    try {
      renderWithProviders({ server });
      await user.click(await screen.findByRole('button', { name: 'Download' }));
      await waitFor(() => expect(capture.clicked).toHaveLength(1));
      expect(server.downloadCalls).toEqual([{ recordingId: 'rec-dl', disposition: 'attachment' }]);
      expect(capture.clicked[0].download).toBe('meeting-recording-rec-dl.mp4');
      expect(capture.clicked[0].target).toBe('_blank');
      expect(capture.clicked[0].href).toContain('rec-dl-1.mp4');
    } finally {
      capture.restore();
    }
  }, 15000);

  it('host Delete asks first, cancels cleanly, then deletes only on confirm', async () => {
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-del', createdAt: '2026-12-14T15:00:00.000Z' }),
        makeRecording({
          id: 'rec-proc',
          status: 'processing',
          durationSeconds: null,
          sizeBytes: null,
          createdAt: '2026-12-14T16:00:00.000Z',
        }),
      ],
      10
    );
    const user = userEvent.setup();
    renderWithProviders({ server, isHost: true });

    expect(await screen.findByText('Processing...')).toBeTruthy();
    expectAbsent(within(rowContaining('Processing...')).queryByRole('button', { name: 'Delete' }));

    const readyRow = rowContaining(/42:04/);
    await user.click(within(readyRow).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Delete recording?')).toBeTruthy();
    expect(within(dialog).getByText(/permanently deletes/)).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(server.deleteCalls).toEqual([]);
    expect(screen.getByText(/42:04/)).toBeTruthy();

    await user.click(within(readyRow).getByRole('button', { name: 'Delete' }));
    const confirmDialog = await screen.findByRole('dialog');
    await user.click(within(confirmDialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(server.deleteCalls).toEqual(['rec-del']));
    await waitFor(() => expectAbsent(screen.queryByText(/42:04/)));
    expect(await screen.findByText('Processing...')).toBeTruthy();
  }, 20000);

  it('hides Delete from non-hosts', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-nohost' })]);
    renderWithProviders({ server, isHost: false });
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: 'Delete' })).toHaveLength(0);
  }, 15000);
});

function makeBarSnapshot(): MediaSessionSnapshot {
  return {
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
}

function makeBarSession(): MediaSession {
  return {
    getSnapshot: () => makeBarSnapshot(),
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

function FlagOffBar() {
  const { canAccess } = useAccess();
  const meeting = {
    id: MEETING_ID,
    kind: 'instant',
    status: 'live',
    title: 'Flag Off Parity',
    hostId: ALEX_ID,
    participants: [{ userId: ALEX_ID, role: 'host', admissionState: 'admitted' }],
  } as unknown as MeetingDetail;
  const sessionState: MeetingSessionState = {
    phase: 'connected',
    session: makeBarSession(),
    snapshot: makeBarSnapshot(),
    errorMessage: null,
    join: () => Promise.resolve(),
    leave: () => Promise.resolve(),
    resetPhase: () => {},
  };
  return (
    <MeetingControlBar
      meeting={meeting}
      sessionState={sessionState}
      isHost
      onPanelChange={() => {}}
      canRecord={canAccess('meetings.recording')}
      recordingActive={false}
      recordingStatus={null}
      onStartRecording={() => {}}
      onStopRecording={() => {}}
    />
  );
}

describe('recording capability off (flag-off parity)', () => {
  it('hides Record while list, Play, Download and host Delete still work', async () => {
    const restore = stubMatchMedia({ '(min-width: 640px)': true, '(min-width: 1024px)': true });
    const server = createFakeServer([makeRecording({ id: 'rec-flagoff' })]);
    const capture = captureAnchorClicks();
    const user = userEvent.setup();
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={createFakeRuntime(server)}>
            <AccessProvider config={API_ONLY} capabilities={['meetings', 'meetings.host']}>
              <TooltipProvider>
                <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
                  <StageBox>
                    <FlagOffBar />
                    <MeetingRecordingsPanel
                      meetingId={MEETING_ID}
                      isHost
                      viewerZone="UTC"
                      showToast={() => {}}
                    />
                  </StageBox>
                </AchillesProvider>
              </TooltipProvider>
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );

      const barEl = document.querySelector<HTMLElement>('[data-controls]');
      if (!barEl) throw new Error('no control bar');
      expectAbsent(within(barEl).queryByRole('button', { name: 'Start recording' }));
      expect(within(barEl).getByRole('button', { name: 'Recordings' })).toBeTruthy();

      // Play still works.
      await user.click(await screen.findByRole('button', { name: 'Play' }));
      const video = await findVideo();
      await waitFor(() => expect(video.getAttribute('src')).toContain('rec-flagoff-'));

      // Download still works.
      await user.click(screen.getByRole('button', { name: 'Close dialog' }));
      await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
      await user.click(screen.getByRole('button', { name: 'Download' }));
      await waitFor(() => expect(capture.clicked).toHaveLength(1));
      expect(server.downloadCalls.some((c) => c.disposition === 'attachment')).toBe(true);

      // Host Delete still works.
      await user.click(screen.getByRole('button', { name: 'Delete' }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(server.deleteCalls).toEqual(['rec-flagoff']));
    } finally {
      capture.restore();
      restore();
    }
  }, 25000);
});

describe('recording buttons are named', () => {
  it('every button in the recordings list has an accessible name', async () => {
    const server = createFakeServer([makeRecording({ id: 'rec-named' })], 10);
    const { view } = renderWithProviders({ server, isHost: true });
    expect(await screen.findByRole('button', { name: 'Play' })).toBeTruthy();
    const root = view.container;
    expectEveryButtonNamed(root);
  }, 15000);
});

describe('recordings list drops a deleted recording live', () => {
  function renderLiveList(server: FakeRecordingServer, fakeWs: ReturnType<typeof createFakeBrowserWs>) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={createFakeRuntime(server, fakeWs.ws)}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingRosterSync />
              <MeetingRecordingsPanel meetingId={MEETING_ID} isHost={false} viewerZone="UTC" showToast={() => {}} />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
  }

  function deletedFrame(meetingId: string, recordingId: string) {
    return {
      type: 'event',
      event: {
        id: `ev-deleted-${recordingId}`,
        type: 'meeting.recording_deleted',
        occurredAt: T1,
        tenantId: 'org-1',
        data: { meetingId, recordingId },
      },
    };
  }

  it('drops the row from an open panel when meeting.recording_deleted arrives, without reopening it', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-kept', durationSeconds: 2524 }),
        makeRecording({
          id: 'rec-deleted',
          durationSeconds: 61,
          createdAt: '2026-12-14T16:00:00.000Z',
          updatedAt: '2026-12-14T16:00:00.000Z',
        }),
      ],
      10
    );
    const view = renderLiveList(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));

    // The server deletes the row before it sends the event, so a refetch would not bring it back.
    server.recordings = server.recordings.filter((r) => r.id !== 'rec-deleted');
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-deleted'));
      await tick();
    });

    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
    expect(view.container.querySelector('li')?.textContent).toContain('42:04');
  });

  it('removes the row from the cache at once, while the refetch the event triggers is still held', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-kept', durationSeconds: 2524 }),
        makeRecording({
          id: 'rec-deleted',
          durationSeconds: 61,
          createdAt: '2026-12-14T16:00:00.000Z',
          updatedAt: '2026-12-14T16:00:00.000Z',
        }),
      ],
      10
    );
    const view = renderLiveList(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));

    // The server still lists the row, and the list request the event triggers is held open. A plain
    // invalidation can only refetch, so the row leaves the screen only through the setQueryData path.
    let releaseList: () => void = () => {};
    server.heldListGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-deleted'));
      await tick();
    });
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
    expect(view.container.querySelector('li')?.textContent).toContain('42:04');

    // Release the held refetch once the server has dropped the row, so the panel settles on what the server holds.
    server.recordings = server.recordings.filter((r) => r.id !== 'rec-deleted');
    server.heldListGate = null;
    releaseList();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
  });

  it('keeps every row when the deleted frame names another meeting', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-a' }),
        makeRecording({
          id: 'rec-b',
          createdAt: '2026-12-14T16:00:00.000Z',
          updatedAt: '2026-12-14T16:00:00.000Z',
        }),
      ],
      10
    );
    const view = renderLiveList(server, fakeWs);
    const socket = await fakeWs.connectAndOpen();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));

    await act(async () => {
      socket.receive(deletedFrame('meeting-other', 'rec-a'));
      await tick();
      await tick();
    });
    expect(view.container.querySelectorAll('li')).toHaveLength(2);
  });
});

describe('a remote delete closes the open player', () => {
  const SEED_MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01';
  function deletedFrame(meetingId: string, recordingId: string) {
    return {
      type: 'event',
      event: {
        id: `ev-del-${recordingId}`,
        type: 'meeting.recording_deleted',
        occurredAt: T1,
        tenantId: 'org-1',
        data: { meetingId, recordingId },
      },
    };
  }
  function expectDeletedToast(toasts: ToastCall[]) {
    const hits = toasts.filter((t) => t.title === 'Recording deleted');
    expect(hits).toHaveLength(1);
    expect(hits[0].description).toContain('deleted');
  }

  it('Door 2: the live deleted frame closes the player with a notice, after a plain refetch leaves it open', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-kept' }),
        makeRecording({ id: 'rec-playing', durationSeconds: 61, createdAt: '2026-12-14T16:00:00.000Z', updatedAt: '2026-12-14T16:00:00.000Z' }),
      ],
      10
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const toasts: ToastCall[] = [];
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={createFakeRuntime(server, fakeWs.ws)}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingRosterSync />
              <MeetingRecordingsPanel meetingId={MEETING_ID} isHost={false} viewerZone="UTC" showToast={(t, d, tone) => toasts.push({ title: t, description: d, tone })} />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    const socket = await fakeWs.connectAndOpen();
    const user = userEvent.setup();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(2));
    await user.click(within(rowContaining(/1:01/)).getByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');
    const video = await findVideo();
    await waitFor(() => expect(video.getAttribute('src')).toContain('rec-playing-'));

    // A transient refetch that still contains the recording must not close the player or toast.
    await act(async () => {
      await qc.invalidateQueries({ predicate: (q) => q.queryKey.includes('recordings') });
    });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(toasts.filter((t) => t.title === 'Recording deleted')).toHaveLength(0);

    server.recordings = server.recordings.filter((r) => r.id !== 'rec-playing');
    await act(async () => {
      socket.receive(deletedFrame(MEETING_ID, 'rec-playing'));
      await tick();
    });
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expectDeletedToast(toasts);
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
  }, 20000);

  it('Door 1: a host delete over the demo door closes a viewer player with a notice', async () => {
    const demo = createDemoRuntime();
    demo.fetch.setActingUser(JORDAN_ID);
    const listRes = await demo.fetch(`/v1/meetings/${SEED_MEETING_ID}/recordings`);
    expect(listRes.status).toBe(200);
    const recordingId = ((await listRes.json()) as { data: Array<{ id: string }> }).data[0].id;
    const runtime = createAppRuntime({ mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' }, demo);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const toasts: ToastCall[] = [];
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingRosterSync />
              <MeetingRecordingsPanel meetingId={SEED_MEETING_ID} isHost={false} viewerZone="UTC" showToast={(t, d, tone) => toasts.push({ title: t, description: d, tone })} />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    runtime.ws.connect();
    await waitFor(() => expect(runtime.ws.state()).toBe('open'));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play' }));
    await screen.findByRole('dialog');

    demo.fetch.setActingUser(ALEX_ID);
    const delRes = await demo.fetch(`/v1/meetings/${SEED_MEETING_ID}/recordings/${recordingId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(204);
    demo.fetch.setActingUser(JORDAN_ID);

    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expectDeletedToast(toasts);
    expect(await screen.findByText('No recordings yet.')).toBeTruthy();
  }, 20000);
});

describe('a recording_ready frame without the newer fields', () => {
  it('asks for the list again and changes no row, while a broken frame is dropped', async () => {
    const fakeWs = createFakeBrowserWs();
    const row = makeRecording({ id: 'rec-old', status: 'processing', durationSeconds: null, sizeBytes: null });
    const server = createFakeServer([row], 10);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={createFakeRuntime(server, fakeWs.ws)}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingRosterSync />
              <MeetingRecordingsPanel meetingId={MEETING_ID} isHost viewerZone="UTC" showToast={() => {}} />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    const socket = await fakeWs.connectAndOpen();
    expect(await screen.findByText('Processing...')).toBeTruthy();

    const { isDeletable, isDelayed, expectedReadyAt, hasMissingPeople, hasMissingPictures, ...older } =
      makeRecording({ id: 'rec-old' });
    const receive = async (recording: object) => {
      await act(async () => {
        socket.receive({
          type: 'event',
          event: {
            id: `ev-ready-${Math.random()}`,
            type: 'meeting.recording_ready',
            occurredAt: T1,
            tenantId: 'org-1',
            data: { meetingId: MEETING_ID, recording },
          },
        });
        await tick();
      });
    };
    // Every refetch from here on is held, so only a frame itself could change the row.
    server.heldListGate = new Promise<void>(() => {});
    const listCallsBefore = server.listCalls;

    await receive({ ...older, status: 'bogus' });
    expect(server.listCalls).toBe(listCallsBefore);

    await receive(older);
    await waitFor(() => expect(server.listCalls).toBe(listCallsBefore + 1));
    expect(screen.getByText('Processing...')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Play' }));
    expectAbsent(screen.queryByRole('button', { name: 'Delete' }));
  }, 20000);
});

describe('delete follows isDeletable, not the status', () => {
  const processing = { status: 'processing', durationSeconds: null, sizeBytes: null } as const;

  function deleteButtons(row: HTMLElement) {
    return within(row).queryAllByRole('button', { name: 'Delete' });
  }

  it('offers Delete on a processing row only when it says so, and hides it on a ready row that does not', async () => {
    const server = createFakeServer(
      [
        makeRecording({ id: 'rec-yes', ...processing, isDeletable: true, createdAt: '2026-12-14T17:00:00.000Z' }),
        makeRecording({ id: 'rec-no', ...processing, isDeletable: false, createdAt: '2026-12-13T17:00:00.000Z' }),
        makeRecording({ id: 'rec-held', isDeletable: false }),
      ],
      10
    );
    const view = renderWithProviders({ server, isHost: true }).view;
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(3));
    const [yes, no, held] = [...view.container.querySelectorAll('li')];
    expect(deleteButtons(yes)).toHaveLength(1);
    expect(deleteButtons(no)).toHaveLength(0);
    expect(deleteButtons(held)).toHaveLength(0);
    expect(within(held).getByRole('button', { name: 'Play' })).toBeTruthy();
  }, 15000);

  it('flips Delete on a live recording_changed frame while the refetch is still held, ignoring an older frame', async () => {
    const fakeWs = createFakeBrowserWs();
    const server = createFakeServer([makeRecording({ id: 'rec-live', ...processing, isDeletable: false })], 10);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={createFakeRuntime(server, fakeWs.ws)}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingRosterSync />
              <MeetingRecordingsPanel meetingId={MEETING_ID} isHost viewerZone="UTC" showToast={() => {}} />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    const socket = await fakeWs.connectAndOpen();
    await waitFor(() => expect(view.container.querySelectorAll('li')).toHaveLength(1));
    const row = view.container.querySelector('li')!;
    expect(deleteButtons(row)).toHaveLength(0);

    // Every refetch from here on is held, so only the frame itself can change the row.
    server.heldListGate = new Promise<void>(() => {});
    const send = async (isDeletable: boolean, updatedAt: string) => {
      await act(async () => {
        socket.receive({
          type: 'event',
          event: {
            id: `ev-${updatedAt}`,
            type: 'meeting.recording_changed',
            occurredAt: updatedAt,
            tenantId: 'org-1',
            data: {
              meetingId: MEETING_ID,
              recordingId: 'rec-live',
              sessionNumber: 1,
              status: 'processing',
              isDeletable,
              startedBy: ALEX_ID,
              startedAt: T1,
              endedAt: T1,
              endReason: 'host_stopped',
              updatedAt,
            },
          },
        });
        await tick();
      });
    };

    await send(true, '2026-12-14T15:01:00.000Z');
    await waitFor(() => expect(deleteButtons(row)).toHaveLength(1));
    await send(false, '2026-12-14T15:02:00.000Z');
    await waitFor(() => expect(deleteButtons(row)).toHaveLength(0));
    await send(true, '2026-12-14T15:01:00.000Z');
    expect(deleteButtons(row)).toHaveLength(0);
    expect(within(row).getByText('Processing...')).toBeTruthy();
  }, 15000);
});
