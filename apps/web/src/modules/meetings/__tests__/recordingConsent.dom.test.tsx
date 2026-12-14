import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import type { FeatureKey } from '../../../api/access';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import type { JoinMeetingResponse, MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import { triggerRecordingDownload } from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import type {
  MediaConnectOptions,
  MediaSession,
  MediaSessionAdapter,
  MediaSessionSnapshot,
} from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { useMeetingRecordings } from '../../../api/queries/useMeetingRecordings';
import type {
  ActiveRecordingResponse,
  MeetingRecordingResponse,
  WithActiveRecording,
} from '../../../api/recordingContractStandIn';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { resetRecordingConsent } from '../state/recordingState';
import { useMeetingRecording } from '../state/useMeetingRecording';
import { useMeetingSession } from '../state/useMeetingSession';

const USER_ID = 'user-1';
const HOST_ID = 'host-1';
const MEETING_ID = 'meeting-1';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:01:00.000Z';

function makeMeeting(
  overrides: Partial<WithActiveRecording<MeetingDetail>> = {}
): WithActiveRecording<MeetingDetail> {
  return {
    id: MEETING_ID,
    kind: 'instant',
    status: 'live',
    title: 'Weekly Sync',
    hostId: HOST_ID,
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
    participants: [
      {
        userId: HOST_ID,
        role: 'host',
        admissionState: 'admitted',
        presenceState: 'connected',
        invitedAt: T1,
      },
      {
        userId: USER_ID,
        role: 'participant',
        admissionState: 'admitted',
        presenceState: 'invited',
        invitedAt: T1,
      },
    ],
    activeRecording: null,
    ...overrides,
  };
}

function makeActiveRec(
  id = 'rec-1',
  status: ActiveRecordingResponse['status'] = 'recording',
  updatedAt = T2
): ActiveRecordingResponse {
  return {
    id,
    sessionNumber: 1,
    status,
    startedBy: HOST_ID,
    startedAt: T2,
    updatedAt,
  };
}

class FakeMediaSession implements MediaSession {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  screenCalls: boolean[] = [];
  leaveCalls = 0;
  refuseMicOnEnable = false;
  micHold: Promise<void> | null = null;
  callOrder: string[] = [];
  private listeners = new Set<() => void>();
  private snap: MediaSessionSnapshot;

  constructor(options: MediaConnectOptions, initialRecording = false) {
    const consented = options.isRecordingConsented
      ? (options.isRecordingConsented as (r?: boolean) => boolean)(initialRecording)
      : !initialRecording;
    const autoPublish = !(options.suppressAutoPublishIfRecording && !consented);
    this.snap = {
      connection: 'connected',
      participants: [
        {
          identity: options.identity,
          userId: options.userId,
          isLocal: true,
          micOn: autoPublish ? options.micOn : false,
          cameraOn: autoPublish ? options.cameraOn : false,
          screenSharing: false,
          isSpeaking: false,
          handRaised: false,
        },
      ],
      reactions: [],
      mutedByHost: false,
      disconnectReason: null,
      isRecording: initialRecording,
      reconnectEpoch: 0,
    };
  }

  getSnapshot(): MediaSessionSnapshot {
    return this.snap;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitPatch(patch: Partial<MediaSessionSnapshot>, localPatch?: Partial<MediaSessionSnapshot['participants'][0]>): void {
    const nextParticipants = localPatch
      ? this.snap.participants.map((p) => (p.isLocal ? { ...p, ...localPatch } : p))
      : this.snap.participants;
    this.snap = {
      ...this.snap,
      ...patch,
      participants: nextParticipants,
    };
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  async setMicrophone(on: boolean): Promise<void> {
    this.callOrder.push(`mic:${on}`);
    this.micCalls.push(on);
    if (on && this.micHold) await this.micHold;
    this.emitPatch({}, { micOn: on && this.refuseMicOnEnable ? false : on });
  }
  async setCamera(on: boolean): Promise<void> {
    this.callOrder.push(`cam:${on}`); this.camCalls.push(on); this.emitPatch({}, { cameraOn: on });
  }
  async setScreenShare(on: boolean): Promise<void> {
    this.callOrder.push(`screen:${on}`); this.screenCalls.push(on); this.emitPatch({}, { screenSharing: on });
  }

  async setHandRaised(): Promise<void> {}
  async sendReaction(): Promise<void> {}
  attach(): () => void {
    return () => {};
  }

  async leave(): Promise<void> {
    this.callOrder.push('leave');
    this.leaveCalls += 1;
  }
}

interface HarnessOptions {
  meeting: WithActiveRecording<MeetingDetail>;
  currentUserId?: string;
  isHost?: boolean;
  onJoin?: (callNumber: number) => WithActiveRecording<JoinMeetingResponse> | Promise<WithActiveRecording<JoinMeetingResponse>>;
  onGetMeeting?: () => WithActiveRecording<MeetingDetail> | Promise<WithActiveRecording<MeetingDetail>>;
  onStartRecording?: () => MeetingRecordingResponse | Promise<MeetingRecordingResponse>;
  onConnect?: (opts: MediaConnectOptions) => void | Promise<void>;
  initialMediaRecording?: boolean;
  onUnexpectedEnd?: (msg: string) => void;
}

function createHarness(opts: HarnessOptions) {
  let joinCalls = 0;
  let connectCalls: MediaConnectOptions[] = [];
  let sessions: FakeMediaSession[] = [];
  const fakeWs = createFakeBrowserWs();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
        joinCalls += 1;
        if (opts.onJoin) {
          return (await opts.onJoin(joinCalls)) as T;
        }
        return {
          serverUrl: 'wss://livekit.local',
          token: `tok-${joinCalls}`,
          identity: 'user-1-id',
          activeRecording: null,
        } as T;
      }
      if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/recordings`) {
        if (opts.onStartRecording) {
          return (await opts.onStartRecording()) as T;
        }
        return {
          id: 'rec-host-own',
          meetingId: MEETING_ID,
          sessionNumber: 1,
          status: 'recording',
          startedBy: HOST_ID,
          startedAt: T2,
          endedAt: null,
          endReason: null,
          durationSeconds: null,
          sizeBytes: null,
          contentType: 'video/mp4',
          createdAt: T2,
          updatedAt: T2,
        } as T;
      }
      if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) {
        if (opts.onGetMeeting) return (await opts.onGetMeeting()) as T;
        return currentMeeting as T;
      }
      if (req.method === 'GET' && req.path.startsWith(`/v1/meetings/${MEETING_ID}/recordings`)) {
        return { data: [], nextCursor: null } as T;
      }
      throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
    },
  };

  const mediaAdapter: MediaSessionAdapter = {
    async connect(connectOpts) {
      connectCalls.push(connectOpts);
      if (opts.onConnect) await opts.onConnect(connectOpts);
      const sess = new FakeMediaSession(connectOpts, opts.initialMediaRecording ?? false);
      sessions.push(sess);
      return sess;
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
    mediaAdapter: () => mediaAdapter,
  };

  function Probe({
    meeting,
    userId,
    isHost,
    onUnexpectedEnd,
  }: {
    meeting: WithActiveRecording<MeetingDetail>;
    userId: string;
    isHost: boolean;
    onUnexpectedEnd?: (msg: string) => void;
  }) {
    const sess = useMeetingSession(meeting, userId);
    const rec = useMeetingRecording({
      meeting,
      snapshot: sess.snapshot,
      isHost,
      onUnexpectedEnd,
    });
    const local = sess.snapshot?.participants.find((p) => p.isLocal);
    return (
      <div>
        <MeetingRosterSync />
        <span data-testid="phase">{sess.phase}</span>
        <span data-testid="error">{sess.errorMessage ?? ''}</span>
        <span data-testid="prompt-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
        <span data-testid="prompt-id">{sess.consentPrompt?.recordingId ?? 'null'}</span>
        <span data-testid="prompt-mic">{String(sess.consentPrompt?.willEnableMic ?? false)}</span>
        <span data-testid="prompt-cam">{String(sess.consentPrompt?.willEnableCamera ?? false)}</span>
        <span data-testid="prompt-screen">{String(sess.consentPrompt?.screenShareStopped ?? false)}</span>
        <span data-testid="local-mic">{String(local?.micOn ?? false)}</span>
        <span data-testid="local-cam">{String(local?.cameraOn ?? false)}</span>
        <span data-testid="local-screen">{String(local?.screenSharing ?? false)}</span>
        <span data-testid="effective-active">{String(rec.effectiveRecording.isActive)}</span>
        <span data-testid="effective-id">{rec.effectiveRecording.recordingId ?? 'null'}</span>
        <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>
          Join
        </button>
        <button type="button" onClick={() => void sess.acceptConsent()}>
          Stay
        </button>
        <button type="button" onClick={() => void sess.declineConsent()}>
          LeaveConsent
        </button>
        <button type="button" onClick={() => void sess.leave()}>
          LeaveRoom
        </button>
        <button type="button" onClick={() => void rec.startRecording().catch(() => {})}>
          StartRec
        </button>
      </div>
    );
  }

  let currentMeeting = opts.meeting;
  const userId = opts.currentUserId ?? USER_ID;
  const isHost = opts.isHost ?? false;

  const socketPromise = fakeWs.connectAndOpen();
  const view = render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <Probe
            meeting={currentMeeting}
            userId={userId}
            isHost={isHost}
            onUnexpectedEnd={opts.onUnexpectedEnd}
          />
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>
  );

  return {
    qc,
    getJoinCalls: () => joinCalls,
    getConnectCalls: () => connectCalls,
    getLastSession: () => sessions[sessions.length - 1] ?? null,
    getSessions: () => sessions,
    rerenderMeeting(next: WithActiveRecording<MeetingDetail>) {
      currentMeeting = next;
      view.rerender(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={API_ONLY} capabilities={['meetings']}>
              <Probe
                meeting={currentMeeting}
                userId={userId}
                isHost={isHost}
                onUnexpectedEnd={opts.onUnexpectedEnd}
              />
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );
    },
    async receiveWs(frame: unknown) {
      const sock = await socketPromise;
      await act(async () => {
        sock.receive(frame);
        await tick();
      });
    },
    async openSocket() {
      return socketPromise;
    },
    stop() {
      view.unmount();
      fakeWs.ws.disconnect();
    },
  };
}

describe('recording consent state machine', () => {
  beforeEach(() => {
    resetRecordingConsent();
  });

  afterEach(() => {
    cleanup();
    resetRecordingConsent();
  });

  it('direct late joiner: blocks joinMeeting and mediaAdapter.connect until Stay, and Leave exits with zero tracks', async () => {
    const user = userEvent.setup();
    const h = createHarness({
      meeting: makeMeeting({ activeRecording: makeActiveRec('rec-direct') }),
    });
    await h.openSocket();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(screen.getByTestId('phase').textContent).toBe('consent');
    expect(screen.getByTestId('prompt-reason').textContent).toBe('pre_join');
    expect(h.getJoinCalls()).toBe(0);
    expect(h.getConnectCalls()).toHaveLength(0);

    // Leave exits without ever calling POST /join or mediaAdapter.connect.
    await user.click(screen.getByRole('button', { name: 'LeaveConsent' }));
    expect(screen.getByTestId('phase').textContent).toBe('idle');
    expect(h.getJoinCalls()).toBe(0);
    expect(h.getConnectCalls()).toHaveLength(0);

    // Join again, then Stay connects and publishes.
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(screen.getByTestId('phase').textContent).toBe('consent');
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(h.getJoinCalls()).toBe(1);
    expect(h.getConnectCalls()).toHaveLength(1);
    expect(screen.getByTestId('local-mic').textContent).toBe('true');
    expect(screen.getByTestId('local-cam').textContent).toBe('true');
    h.stop();
  });

  it('lobby admission while recording runs: gates before POST /join and mediaAdapter.connect on Leave and Stay', async () => {
    const user = userEvent.setup();
    let allowJoin = false;
    const h = createHarness({
      meeting: makeMeeting({
        isLobbyEnabled: true,
        participants: [
          { userId: HOST_ID, role: 'host', admissionState: 'admitted', presenceState: 'connected', invitedAt: T1 },
          { userId: USER_ID, role: 'participant', admissionState: 'pending', presenceState: 'invited', invitedAt: T1 },
        ],
      }),
      onJoin: () => {
        if (!allowJoin) {
          throw new ApiError({ status: 403, code: 'meeting_not_admitted', message: 'Waiting in lobby' });
        }
        return { serverUrl: 'wss://livekit.local', token: 'tok-admitted', identity: 'user-1-id', activeRecording: null };
      },
    });
    await h.openSocket();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('waiting'));
    expect(h.getJoinCalls()).toBe(1);

    // Host admits while a recording is active.
    allowJoin = true;
    h.rerenderMeeting(
      makeMeeting({
        isLobbyEnabled: true,
        activeRecording: makeActiveRec('rec-lobby'),
        participants: [
          { userId: HOST_ID, role: 'host', admissionState: 'admitted', presenceState: 'connected', invitedAt: T1 },
          { userId: USER_ID, role: 'participant', admissionState: 'admitted', presenceState: 'invited', invitedAt: T1 },
        ],
      })
    );

    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('lobby');
    // Still only the initial waiting POST /join; NO second join and NO mediaAdapter.connect.
    expect(h.getJoinCalls()).toBe(1);
    expect(h.getConnectCalls()).toHaveLength(0);

    // Leave exits cleanly without connecting.
    await user.click(screen.getByRole('button', { name: 'LeaveConsent' }));
    expect(screen.getByTestId('phase').textContent).toBe('idle');
    expect(h.getConnectCalls()).toHaveLength(0);

    // Now test Stay from lobby consent.
    resetRecordingConsent();
    allowJoin = false;
    h.rerenderMeeting(
      makeMeeting({
        isLobbyEnabled: true,
        activeRecording: null,
        participants: [
          { userId: HOST_ID, role: 'host', admissionState: 'admitted', presenceState: 'connected', invitedAt: T1 },
          { userId: USER_ID, role: 'participant', admissionState: 'pending', presenceState: 'invited', invitedAt: T1 },
        ],
      })
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('waiting'));
    allowJoin = true;
    h.rerenderMeeting(
      makeMeeting({
        isLobbyEnabled: true,
        activeRecording: makeActiveRec('rec-lobby-2'),
        participants: [
          { userId: HOST_ID, role: 'host', admissionState: 'admitted', presenceState: 'connected', invitedAt: T1 },
          { userId: USER_ID, role: 'participant', admissionState: 'admitted', presenceState: 'invited', invitedAt: T1 },
        ],
      })
    );
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(h.getConnectCalls()).toHaveLength(1);
    h.stop();
  });

  it('race during POST /join: drops unused token without connecting and re-calls POST /join on Stay', async () => {
    const user = userEvent.setup();
    const h = createHarness({
      meeting: makeMeeting({ activeRecording: null }),
      onJoin: (callNumber) => ({
        serverUrl: 'wss://livekit.local',
        token: `tok-${callNumber}`,
        identity: 'user-1-id',
        activeRecording: makeActiveRec('rec-post-join'),
      }),
    });
    await h.openSocket();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('post_join');
    expect(h.getJoinCalls()).toBe(1);
    expect(h.getConnectCalls()).toHaveLength(0);

    // Stay requests a fresh token via a second POST /join, then connects.
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(h.getJoinCalls()).toBe(2);
    expect(h.getConnectCalls()).toHaveLength(1);
    expect(h.getConnectCalls()[0].token).toBe('tok-2');
    h.stop();
  });

  it('race between POST /join and room.connect(): suppresses auto-publish before Stay, Leave disconnects with zero tracks, Stay publishes & shows joinNotice if refused', async () => {
    const user = userEvent.setup();
    const h = createHarness({
      meeting: makeMeeting({ activeRecording: null }),
      initialMediaRecording: true,
    });
    await h.openSocket();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('connect_race'));
    expect(screen.getByTestId('prompt-mic').textContent).toBe('true');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');
    expect(h.getConnectCalls()[0].suppressAutoPublishIfRecording).toBe(true);
    const s1 = h.getLastSession()!;
    expect(s1.micCalls).toEqual([]);
    expect(s1.camCalls).toEqual([]);
    expect(s1.screenCalls).toEqual([]);
    expect(screen.getByTestId('error').textContent).toBe('');

    // Leave disconnects with zero tracks ever published.
    await user.click(screen.getByRole('button', { name: 'LeaveConsent' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    expect(s1.leaveCalls).toBe(1);
    expect(s1.micCalls).toEqual([]);
    expect(s1.camCalls).toEqual([]);

    // Rejoin into connect_race, simulate mic device refusal when Stay enables it -> joinNotice appears only after Stay.
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('connect_race'));
    const s2 = h.getLastSession()!;
    s2.refuseMicOnEnable = true;

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(s2.micCalls).toEqual([true]);
    expect(s2.camCalls).toEqual([true]);
    expect(screen.getByTestId('error').textContent).toContain('microphone could not start');
    h.stop();
  });

  it('already connected when recording starts: prompts non-initiating participant, binds LiveKit sentinel without double prompt, and holds initiating host tab for its own id only', async () => {
    const user = userEvent.setup();
    const unexpected: string[] = [];

    // 1) Non-initiating participant with LiveKit flag arriving first -> Stay -> WS rec-1 arrives -> no double prompt.
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));
    expect(screen.getByTestId('prompt-id').textContent).toBe('null');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');

    // WS arrives for the continuous recording -> automatically bound to rec-lk-1, NO second prompt.
    await guest.receiveWs({
      type: 'event',
      event: {
        id: 'ev-rec-1',
        type: 'meeting.recording_changed',
        occurredAt: T2,
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-lk-1',
          sessionNumber: 1,
          status: 'recording',
          startedBy: HOST_ID,
          startedAt: T2,
          endedAt: null,
          endReason: null,
          updatedAt: T2,
        },
      },
    });
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    expect(screen.getByTestId('effective-id').textContent).toBe('rec-lk-1');

    // A NEW recording (rec-lk-2) after rec-lk-1 stops DOES prompt, and Leave disconnects.
    await guest.receiveWs({
      type: 'event',
      event: {
        id: 'ev-rec-1-end',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:02:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-lk-1',
          sessionNumber: 1,
          status: 'processing',
          startedBy: HOST_ID,
          startedAt: T2,
          endedAt: '2026-12-14T10:02:00.000Z',
          endReason: 'host_stopped',
          updatedAt: '2026-12-14T10:02:00.000Z',
        },
      },
    });
    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: false });
    });
    await guest.receiveWs({
      type: 'event',
      event: {
        id: 'ev-rec-2',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:03:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-lk-2',
          sessionNumber: 1,
          status: 'starting',
          startedBy: HOST_ID,
          startedAt: '2026-12-14T10:03:00.000Z',
          endedAt: null,
          endReason: null,
          updatedAt: '2026-12-14T10:03:00.000Z',
        },
      },
    });
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-lk-2'));
    await user.click(screen.getByRole('button', { name: 'LeaveConsent' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    guest.stop();
    cleanup();
    resetRecordingConsent();

    // 2) Initiating host tab: auto-consents ONLY its returned recordingId, prompts if a different id arrives, and deduplicates unexpected end toast.
    let resolveStart!: (rec: MeetingRecordingResponse) => void;
    const host = createHarness({
      meeting: makeMeeting(),
      currentUserId: HOST_ID,
      isHost: true,
      onUnexpectedEnd: (msg) => unexpected.push(msg),
      onStartRecording: () =>
        new Promise<MeetingRecordingResponse>((resolve) => {
          resolveStart = resolve;
        }),
    });
    await host.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await user.click(screen.getByRole('button', { name: 'StartRec' }));
    // While POST /recordings is in flight, WS for recording does NOT open consent modal.
    await host.receiveWs({
      type: 'event',
      event: {
        id: 'ev-host-1',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:04:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-host-own',
          sessionNumber: 1,
          status: 'recording',
          startedBy: HOST_ID,
          startedAt: '2026-12-14T10:04:00.000Z',
          endedAt: null,
          endReason: null,
          updatedAt: '2026-12-14T10:04:00.000Z',
        },
      },
    });
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');

    await act(async () => {
      resolveStart({
        id: 'rec-host-own',
        meetingId: MEETING_ID,
        sessionNumber: 1,
        status: 'recording',
        startedBy: HOST_ID,
        startedAt: '2026-12-14T10:04:00.000Z',
        endedAt: null,
        endReason: null,
        durationSeconds: null,
        sizeBytes: null,
        contentType: 'video/mp4',
        createdAt: '2026-12-14T10:04:00.000Z',
        updatedAt: '2026-12-14T10:04:00.000Z',
      });
    });
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');

    // Unexpected end during live meeting notifies host once.
    await host.receiveWs({
      type: 'event',
      event: {
        id: 'ev-host-fail',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:05:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-host-own',
          sessionNumber: 1,
          status: 'failed',
          startedBy: HOST_ID,
          startedAt: '2026-12-14T10:04:00.000Z',
          endedAt: '2026-12-14T10:05:00.000Z',
          endReason: 'egress_lost',
          updatedAt: '2026-12-14T10:05:00.000Z',
        },
      },
    });
    expect(unexpected).toHaveLength(1);
    expect(unexpected[0]).toContain('recorder left');

    // If a DIFFERENT recordingId starts later, even the host is prompted.
    await host.receiveWs({
      type: 'event',
      event: {
        id: 'ev-other',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:06:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-other-tab',
          sessionNumber: 1,
          status: 'recording',
          startedBy: HOST_ID,
          startedAt: '2026-12-14T10:06:00.000Z',
          endedAt: null,
          endReason: null,
          updatedAt: '2026-12-14T10:06:00.000Z',
        },
      },
    });
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-other-tab'));
    host.stop();
  });

  it('reconnect into unconsented recording: disables mic/cam/screen before Stay, restores mic (unless mutedByHost) & cam, keeps screen share off', async () => {
    const user = userEvent.setup();
    const h = createHarness({ meeting: makeMeeting() });
    await h.openSocket();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    const sess = h.getLastSession()!;
    await act(async () => {
      await sess.setScreenShare(true);
    });
    sess.micCalls.length = 0;
    sess.camCalls.length = 0;
    sess.screenCalls.length = 0;

    // Simulate reconnect into unconsented recording while mic/cam/screen were still on in snapshot.
    await act(async () => {
      sess.emitPatch({ reconnectEpoch: 1, isRecording: true, mutedByHost: false });
    });

    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('reconnect'));
    expect(sess.micCalls).toEqual([false]);
    expect(sess.camCalls).toEqual([false]);
    expect(sess.screenCalls).toEqual([false]);
    expect(screen.getByTestId('prompt-mic').textContent).toBe('true');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');
    expect(screen.getByTestId('prompt-screen').textContent).toBe('true');

    // Stay restores mic & cam, leaves screen share off.
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(sess.micCalls).toEqual([false, true]);
    expect(sess.camCalls).toEqual([false, true]);
    expect(sess.screenCalls).toEqual([false]);
    expect(screen.getByTestId('local-screen').textContent).toBe('false');

    // First recording ends before a second recording starts while disconnected.
    await act(async () => {
      sess.emitPatch({ isRecording: false });
    });

    // Now simulate second reconnect into a new recording where host muted the user.
    sess.micCalls.length = 0;
    sess.camCalls.length = 0;
    await h.receiveWs({
      type: 'event',
      event: {
        id: 'ev-rec-reconn-2',
        type: 'meeting.recording_changed',
        occurredAt: '2026-12-14T10:07:00.000Z',
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-reconn-2',
          sessionNumber: 1,
          status: 'recording',
          startedBy: HOST_ID,
          startedAt: '2026-12-14T10:07:00.000Z',
          endedAt: null,
          endReason: null,
          updatedAt: '2026-12-14T10:07:00.000Z',
        },
      },
    });
    await act(async () => {
      sess.emitPatch({ reconnectEpoch: 2, isRecording: true, mutedByHost: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('prompt-mic').textContent).toBe('false');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(sess.micCalls).toEqual([false]); // NOT re-enabled because mutedByHost
    expect(sess.camCalls).toEqual([false, true]);
    h.stop();
  });

  it('calls (kind: call) skip all recording consent gating and auto-publish immediately', async () => {
    const user = userEvent.setup();
    const h = createHarness({
      meeting: makeMeeting({ kind: 'call', activeRecording: makeActiveRec('rec-call') }),
      initialMediaRecording: true,
      onJoin: () => ({
        serverUrl: 'wss://livekit.local',
        token: 'tok-call',
        identity: 'user-1-id',
        activeRecording: makeActiveRec('rec-call'),
      }),
    });
    await h.openSocket();

    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    expect(h.getConnectCalls()[0].suppressAutoPublishIfRecording).toBe(false);
    expect(screen.getByTestId('local-mic').textContent).toBe('true');
    expect(screen.getByTestId('local-cam').textContent).toBe('true');

    await act(async () => {
      h.getLastSession()!.emitPatch({ reconnectEpoch: 1, isRecording: true });
    });
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    h.stop();
  });

  it('MeetingRosterSync patches list/detail monotonically and invalidates recordings on meeting.recording_ready', async () => {
    const h = createHarness({ meeting: makeMeeting() });
    h.qc.setQueryData<WithActiveRecording<MeetingResponse>[]>(meetingKeys.list(0), [
      makeMeeting(),
    ]);
    h.qc.setQueryData<WithActiveRecording<MeetingDetail>>(
      meetingKeys.detail(0, MEETING_ID),
      makeMeeting()
    );
    const invalidated: unknown[][] = [];
    const origInvalidate = h.qc.invalidateQueries.bind(h.qc);
    h.qc.invalidateQueries = (filters, options) => {
      if (filters?.queryKey) invalidated.push([...filters.queryKey]);
      return origInvalidate(filters, options);
    };
    await h.openSocket();

    await h.receiveWs({
      type: 'event',
      event: {
        id: 'ev-sync-1',
        type: 'meeting.recording_changed',
        occurredAt: T2,
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-sync',
          sessionNumber: 1,
          status: 'recording',
          startedBy: HOST_ID,
          startedAt: T2,
          endedAt: null,
          endReason: null,
          updatedAt: T2,
        },
      },
    });

    const cachedDetail = h.qc.getQueryData<WithActiveRecording<MeetingDetail>>(
      meetingKeys.detail(0, MEETING_ID)
    );
    expect(cachedDetail?.activeRecording?.id).toBe('rec-sync');

    // Older frame is ignored (never downgrades activeRecording).
    await h.receiveWs({
      type: 'event',
      event: {
        id: 'ev-sync-old',
        type: 'meeting.recording_changed',
        occurredAt: T1,
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recordingId: 'rec-older',
          sessionNumber: 1,
          status: 'ready',
          startedBy: HOST_ID,
          startedAt: T1,
          endedAt: T1,
          endReason: 'host_stopped',
          updatedAt: T1,
        },
      },
    });
    expect(
      h.qc.getQueryData<WithActiveRecording<MeetingDetail>>(meetingKeys.detail(0, MEETING_ID))
        ?.activeRecording?.id
    ).toBe('rec-sync');

    invalidated.length = 0;
    await h.receiveWs({
      type: 'event',
      event: {
        id: 'ev-ready',
        type: 'meeting.recording_ready',
        occurredAt: T2,
        tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recording: {
            id: 'rec-sync',
            meetingId: MEETING_ID,
            sessionNumber: 1,
            status: 'ready',
            startedBy: HOST_ID,
            startedAt: T2,
            endedAt: T2,
            endReason: 'host_stopped',
            durationSeconds: 30,
            sizeBytes: 1024,
            contentType: 'video/mp4',
            createdAt: T2,
            updatedAt: T2,
          },
        },
      },
    });
    expect(invalidated).toContainEqual([...meetingKeys.recordings(0, MEETING_ID)]);
    h.stop();
  });

  it('useMeetingRecordings uses meetings transport even when meetings.recording capability is off, and triggerRecordingDownload handles real & demo URLs', async () => {
    const requestedFeatures: FeatureKey[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) {
        if (opts.onGetMeeting) return (await opts.onGetMeeting()) as T;
        return currentMeeting as T;
      }
      if (req.method === 'GET' && req.path.startsWith(`/v1/meetings/${MEETING_ID}/recordings`)) {
          return { data: [], nextCursor: null } as T;
        }
        throw new ApiError({ status: 404, code: 'not_found', message: 'Not found' });
      },
    };
    const runtime: RuntimeHandle = {
      router: {
        auth: transport,
        forFeature: (key) => {
          requestedFeatures.push(key);
          return transport;
        },
        external: () => async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      },
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function RecordingsProbe() {
      const q = useMeetingRecordings(MEETING_ID);
      return <span data-testid="rec-status">{q.status}</span>;
    }

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <RecordingsProbe />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId('rec-status').textContent).toBe('success'));
    expect(requestedFeatures.every((k) => k === 'meetings')).toBe(true);

    // triggerRecordingDownload on real URL vs demo URL
    const clicked: Array<{ href: string; download: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    document.createElement = ((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        const anchor = el as HTMLAnchorElement;
        anchor.click = () => {
          clicked.push({ href: anchor.href, download: anchor.download });
        };
      }
      return el;
    }) as typeof document.createElement;

    try {
      let fetchCalls = 0;
      const fakeFetch: FetchLike = async () => {
        fetchCalls += 1;
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      };

      await triggerRecordingDownload(fakeFetch, 'https://s3.example.com/rec.mp4', 'meeting.mp4');
      expect(fetchCalls).toBe(0);
      expect(clicked[0]).toEqual({ href: 'https://s3.example.com/rec.mp4', download: 'meeting.mp4' });

      await triggerRecordingDownload(fakeFetch, 'https://blobs.demo.invalid/rec.mp4', 'demo.mp4');
      expect(fetchCalls).toBe(1);
      expect(clicked[1].download).toBe('demo.mp4');
      expect(clicked[1].href.startsWith('blob:')).toBe(true);
    } finally {
      document.createElement = origCreateElement;
    }
  });

  it('late joiner Stay publishes in recording room, WS starting gates post_join & connect(), and connect_race re-evaluates r1->r2 on Stay', async () => {
    const user = userEvent.setup();
    const h1 = createHarness({ meeting: makeMeeting({ activeRecording: makeActiveRec('r1') }), initialMediaRecording: true });
    await h1.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(screen.getByTestId('local-mic').textContent).toBe('true');
    expect(screen.getByTestId('local-cam').textContent).toBe('true');
    expect(screen.getByTestId('error').textContent).toBe('');
    h1.stop();
    cleanup();
    resetRecordingConsent();

    // WS starting arrives while POST /join is in flight -> enters post_join without mediaAdapter.connect.
    const h2 = createHarness({
      meeting: makeMeeting(),
      onJoin: async () => {
        await h2.receiveWs({ type: 'event', event: { id: 'e1', type: 'meeting.recording_changed', occurredAt: T2, tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r-pre', sessionNumber: 1, status: 'starting', startedBy: HOST_ID, startedAt: T2, endedAt: null, endReason: null, updatedAt: T2 } } });
        return { serverUrl: 'wss://livekit.local', token: 't1', identity: 'u1', activeRecording: null };
      },
    });
    await h2.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('post_join'));
    expect(h2.getConnectCalls()).toHaveLength(0);
    h2.stop();
    cleanup();
    resetRecordingConsent();

    // connect_race open for r1 -> r1 ends & r2 starts -> first Stay updates prompt to r2 without enabling tracks; second Stay enables.
    const h3 = createHarness({ meeting: makeMeeting(), initialMediaRecording: true });
    await h3.openSocket();
    await h3.receiveWs({ type: 'event', event: { id: 'e2', type: 'meeting.recording_changed', occurredAt: T2, tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r1', sessionNumber: 1, status: 'recording', startedBy: HOST_ID, startedAt: T2, endedAt: null, endReason: null, updatedAt: T2 } } });
    // Connect via onJoin=null so initialMediaRecording triggers connect_race for r1.
    resetRecordingConsent();
    h3.rerenderMeeting(makeMeeting({ activeRecording: null }));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('connect_race'));
    await h3.receiveWs({ type: 'event', event: { id: 'e3', type: 'meeting.recording_changed', occurredAt: T2, tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r1', sessionNumber: 1, status: 'recording', startedBy: HOST_ID, startedAt: T2, endedAt: null, endReason: null, updatedAt: T2 } } });
    await h3.receiveWs({ type: 'event', event: { id: 'e4', type: 'meeting.recording_changed', occurredAt: '2026-12-14T10:02:00.000Z', tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r1', sessionNumber: 1, status: 'processing', startedBy: HOST_ID, startedAt: T2, endedAt: '2026-12-14T10:02:00.000Z', endReason: 'host_stopped', updatedAt: '2026-12-14T10:02:00.000Z' } } });
    await h3.receiveWs({ type: 'event', event: { id: 'e5', type: 'meeting.recording_changed', occurredAt: '2026-12-14T10:03:00.000Z', tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r2', sessionNumber: 2, status: 'recording', startedBy: HOST_ID, startedAt: '2026-12-14T10:03:00.000Z', endedAt: null, endReason: null, updatedAt: '2026-12-14T10:03:00.000Z' } } });
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.getByTestId('prompt-id').textContent).toBe('r2');
    expect(h3.getLastSession()!.micCalls).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(h3.getLastSession()!.micCalls).toEqual([true]);
    h3.stop();
  });

  it('prevents null-id teardown prompt & stale LiveKit token swallowing r2, disables tracks before declineConsent leave, and cancels Stay on Leave', async () => {
    const user = userEvent.setup();
    const h = createHarness({ meeting: makeMeeting() });
    await h.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    const sess = h.getLastSession()!;

    // LiveKit-only consent -> r1 processing (while isRecording stays true) -> NO null prompt -> r2 DOES prompt!
    await act(async () => { sess.emitPatch({ isRecording: true }); });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await h.receiveWs({ type: 'event', event: { id: 'ep1', type: 'meeting.recording_changed', occurredAt: T2, tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r1', sessionNumber: 1, status: 'processing', startedBy: HOST_ID, startedAt: T1, endedAt: T2, endReason: 'host_stopped', updatedAt: T2 } } });
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    await h.receiveWs({ type: 'event', event: { id: 'er2', type: 'meeting.recording_changed', occurredAt: '2026-12-14T10:03:00.000Z', tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r2', sessionNumber: 2, status: 'recording', startedBy: HOST_ID, startedAt: '2026-12-14T10:03:00.000Z', endedAt: null, endReason: null, updatedAt: '2026-12-14T10:03:00.000Z' } } });
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('r2'));

    // declineConsent disables mic/cam/screen BEFORE leave().
    await act(async () => { await sess.setScreenShare(true); });
    sess.callOrder.length = 0;
    await user.click(screen.getByRole('button', { name: 'LeaveConsent' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    expect(sess.callOrder.slice(-1)[0]).toBe('leave');
    expect(sess.callOrder.slice(0, -1).sort()).toEqual(['cam:false', 'mic:false', 'screen:false']);
    h.stop();
    cleanup();
    resetRecordingConsent();

    // Leave racing Stay while setMicrophone(true) awaits never calls setCamera(true).
    const hRace = createHarness({ meeting: makeMeeting(), initialMediaRecording: true });
    await hRace.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('connect_race'));
    const sRace = hRace.getLastSession()!;
    let releaseMic!: () => void;
    sRace.micHold = new Promise<void>((r) => { releaseMic = r; });
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await user.click(screen.getByRole('button', { name: 'LeaveRoom' }));
    releaseMic();
    await tick();
    expect(sRace.camCalls).toEqual([]);
    hRace.stop();
  });

  it('verifies r1->r2 via getMeeting on reconnect, surfaces r1 unexpected end while r2 active, and clears missed terminal WS on fresh detail', async () => {
    const user = userEvent.setup();
    const unexpected: string[] = [];
    let detailToReturn = makeMeeting({ activeRecording: makeActiveRec('r1') });
    const h = createHarness({
      meeting: makeMeeting({ activeRecording: makeActiveRec('r1') }),
      isHost: true,
      currentUserId: HOST_ID,
      onGetMeeting: () => detailToReturn,
      onUnexpectedEnd: (m) => unexpected.push(m),
    });
    await h.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    detailToReturn = makeMeeting({ activeRecording: makeActiveRec('r2', 'recording', '2026-12-14T10:03:00.000Z') });
    await act(async () => { h.getLastSession()!.emitPatch({ reconnectEpoch: 1, isRecording: true }); });
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('r2'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('reconnect');
    h.rerenderMeeting(detailToReturn);
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));

    await h.receiveWs({ type: 'event', event: { id: 'ef1', type: 'meeting.recording_changed', occurredAt: '2026-12-14T10:04:00.000Z', tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r1', sessionNumber: 1, status: 'failed', startedBy: HOST_ID, startedAt: T1, endedAt: '2026-12-14T10:04:00.000Z', endReason: 'processing_failed', updatedAt: '2026-12-14T10:04:00.000Z' } } });
    expect(unexpected).toHaveLength(1);
    expect(screen.getByTestId('effective-id').textContent).toBe('r2');

    await h.receiveWs({ type: 'event', event: { id: 'er2a', type: 'meeting.recording_changed', occurredAt: '2026-12-14T10:04:30.000Z', tenantId: 'o', data: { meetingId: MEETING_ID, recordingId: 'r2', sessionNumber: 2, status: 'recording', startedBy: HOST_ID, startedAt: T2, endedAt: null, endReason: null, updatedAt: '2026-12-14T10:04:30.000Z' } } });
    await act(async () => { h.getLastSession()!.emitPatch({ isRecording: false }); });
    h.qc.setQueryData(meetingKeys.detail(0, MEETING_ID), makeMeeting({ activeRecording: null, updatedAt: T1 }));
    h.rerenderMeeting(makeMeeting({ activeRecording: null, updatedAt: T1 }));
    await waitFor(() => expect(screen.getByTestId('effective-active').textContent).toBe('false'));
    h.stop();
  });
});
