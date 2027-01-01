import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, useSyncExternalStore } from 'react';
import { act, render } from '@testing-library/react';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import type { JoinMeetingResponse, MeetingDetail } from '../../../api/clients/meetings';
import type {
  ActiveRecordingResponse,
  MeetingRecordingResponse,
  WithActiveRecording,
} from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import { usePatchMeeting } from '../../../api/queries/useMeetings';
import type { Transport, TransportRequest } from '../../../api/http';
import type {
  MediaConnectOptions,
  MediaSession,
  MediaSessionAdapter,
  MediaSessionSnapshot,
} from '../../../api/media/mediaSession';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { RecordingConsentControls } from '../RecordingConsentControls';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { useMeetingRecording } from '../state/useMeetingRecording';
import { useMeetingSession } from '../state/useMeetingSession';

export const USER_ID = 'user-1';
export const HOST_ID = 'host-1';
export const MEETING_ID = 'meeting-1';
export const OTHER_ID = 'meeting-other';

/** While on, every page also holds a call that is live from the start, as beside the call dock. */
export const besideCall = { on: false };

/** Runs each test a second time beside such a call. */
export const alsoBesideCall = (it: (name: string, run: () => void | Promise<void>) => void): typeof it => (name, run) => {
  it(name, run);
  it(`${name}, beside a call`, async () => {
    besideCall.on = true;
    try { await run(); } finally { besideCall.on = false; }
  });
};
export const T1 = '2026-12-14T10:00:00.000Z';
export const T2 = '2026-12-14T10:01:00.000Z';

export function makeMeeting(overrides: Partial<WithActiveRecording<MeetingDetail>> = {}): WithActiveRecording<MeetingDetail> {
  return {
    id: MEETING_ID, kind: 'instant', status: 'live', title: 'Weekly Sync', hostId: HOST_ID,
    calendarEventId: null, conversationId: null, isChatEnabled: true, isLobbyEnabled: false,
    isLocked: false, startedAt: T1, endedAt: null, endReason: null, createdAt: T1, updatedAt: T1,
    participants: [
      { userId: HOST_ID, role: 'host', admissionState: 'admitted', isConnected: true, participantId: 'participant-host-1' },
      { userId: USER_ID, role: 'participant', admissionState: 'admitted', isConnected: false, participantId: 'participant-user-1' },
    ],
    activeRecording: null,
    isDeviceHoldRequired: true,
    ...overrides,
  };
}

export function makeActiveRec(id = 'rec-1', status: ActiveRecordingResponse['status'] = 'recording', updatedAt = T2): ActiveRecordingResponse {
  return { id, sessionNumber: 1, status, startedBy: HOST_ID, startedAt: T2, updatedAt, isConsentEnforced: false, isOptIn: false };
}

export function wsRec(
  id: string,
  recordingId: string,
  status: MeetingRecordingResponse['status'],
  updatedAt = T2,
  opts: {
    startedAt?: string;
    endedAt?: string | null;
    endReason?: MeetingRecordingResponse['endReason'];
    sessionNumber?: number;
    /** `null` leaves the field out of the frame. */
    isConsentEnforced?: boolean | null;
    isOptIn?: boolean | null;
  } = {}
) {
  return {
    type: 'event',
    event: {
      id,
      type: 'meeting.recording_changed',
      occurredAt: updatedAt,
      tenantId: 'org-1',
      data: {
        meetingId: MEETING_ID,
        recordingId,
        sessionNumber: opts.sessionNumber ?? 1,
        status,
        startedBy: HOST_ID,
        startedAt: opts.startedAt ?? T2,
        endedAt: opts.endedAt ?? null,
        endReason: opts.endReason ?? null,
        updatedAt,
        ...(opts.isConsentEnforced === null ? {} : { isConsentEnforced: opts.isConsentEnforced ?? false }),
        ...(opts.isOptIn === null ? {} : { isOptIn: opts.isOptIn ?? false }),
      },
    },
  };
}

export class FakeMediaSession implements MediaSession {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  screenCalls: boolean[] = [];
  leaveCalls = 0;
  refuseMicOnEnable = false;
  micHold: Promise<void> | null = null;
  callOrder: string[] = [];
  private listeners = new Set<() => void>();
  private snap: MediaSessionSnapshot;

  constructor(options: MediaConnectOptions, initialRecording = false, connectionId?: string) {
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
          screenShareAudioOn: false,
          isSpeaking: false,
          handRaised: false,
        },
      ],
      reactions: [],
      mutedByHost: false,
      disconnectReason: null,
      isRecording: initialRecording,
      reconnectEpoch: 0,
      ...(connectionId ? { connectionId } : {}),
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

export interface ConsentCall {
  path: string;
  connectionId: string;
  decision: 'stay' | 'withdraw';
  revision: number;
}

interface HarnessOptions {
  meeting: WithActiveRecording<MeetingDetail>;
  currentUserId?: string;
  isHost?: boolean;
  onJoin?: (callNumber: number) => WithActiveRecording<JoinMeetingResponse> | Promise<WithActiveRecording<JoinMeetingResponse>>;
  onGetMeeting?: () => WithActiveRecording<MeetingDetail> | Promise<WithActiveRecording<MeetingDetail>>;
  /** Answers a change that the host makes to the meeting. */
  onPatchMeeting?: () => object | Promise<object>;
  onStartRecording?: () => MeetingRecordingResponse | Promise<MeetingRecordingResponse>;
  onConnect?: (opts: MediaConnectOptions) => void | Promise<void>;
  initialMediaRecording?: boolean | (() => boolean);
  onUnexpectedEnd?: (msg: string) => void;
  /** Replaces the fake media session, for tests that run the real adapter. */
  adapter?: MediaSessionAdapter;
  /** Sees every render of the session state, for tests that drive the session itself. */
  onState?: (state: ReturnType<typeof useMeetingSession>) => void;
  /** The media session's own connection id; without it the fake session has none. */
  connectionId?: string;
  /** Answers one consent row; the default stores it as sent. */
  onConsent?: (call: ConsentCall, callNumber: number) => unknown;
}

export function createHarness(opts: HarnessOptions) {
  let joinCalls = 0;
  let hostStarted: ActiveRecordingResponse | null = null;
  let connectCalls: MediaConnectOptions[] = [];
  let sessions: FakeMediaSession[] = [];
  const consentCalls: ConsentCall[] = [];
  const startBodies: unknown[] = [];
  const fakeWs = createFakeBrowserWs();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  // A second session on the same page, as the call dock holds one.
  let other: { kind: 'call' | 'instant'; state: ReturnType<typeof useMeetingSession> | null } | null = null;
  const otherListeners = new Set<() => void>();
  const showOther = (kind: 'call' | 'instant' | null) => act(async () => {
    other = kind && { kind, state: null };
    for (const listener of [...otherListeners]) listener();
  });

  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (req.method === 'POST' && req.path === `/v1/meetings/${OTHER_ID}/join`) {
        return { serverUrl: 'wss://livekit.local', token: 'tok-other', identity: 'user-1-id', activeRecording: null } as T;
      }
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
      if (req.method === 'PUT' && req.path.endsWith('/consent')) {
        const call = { path: req.path, ...(req.body as Omit<ConsentCall, 'path'>) };
        consentCalls.push(call);
        if (opts.onConsent) return (await opts.onConsent(call, consentCalls.length)) as T;
        return { connectionId: call.connectionId, decision: call.decision, revision: call.revision, decidedAt: T2 } as T;
      }
      if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/recordings`) {
        startBodies.push(req.body);
        if (opts.onStartRecording) {
          return (await opts.onStartRecording()) as T;
        }
        hostStarted = makeActiveRec('rec-host-own');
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
      if (req.method === 'PATCH' && req.path === `/v1/meetings/${MEETING_ID}` && opts.onPatchMeeting) {
        return (await opts.onPatchMeeting()) as T;
      }
      if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) {
        if (opts.onGetMeeting) return (await opts.onGetMeeting()) as T;
        // A server that started a recording names it when asked for the meeting.
        return { ...currentMeeting, activeRecording: currentMeeting.activeRecording ?? hostStarted } as T;
      }
      if (req.method === 'GET' && req.path.startsWith(`/v1/meetings/${MEETING_ID}/recordings`)) {
        return { data: [], nextCursor: null } as T;
      }
      throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
    },
  };

  const meetingAdapter: MediaSessionAdapter = opts.adapter ?? {
    async connect(connectOpts) {
      connectCalls.push(connectOpts);
      if (opts.onConnect) await opts.onConnect(connectOpts);
      const recInit = typeof opts.initialMediaRecording === 'function' ? opts.initialMediaRecording() : opts.initialMediaRecording;
      const sess = new FakeMediaSession(connectOpts, recInit ?? false, opts.connectionId);
      sessions.push(sess);
      return sess;
    },
  };

  const mediaAdapter: MediaSessionAdapter = {
    connect: async (connectOpts) =>
      connectOpts.meetingId === OTHER_ID ? new FakeMediaSession(connectOpts, false, 'PA_other') : meetingAdapter.connect(connectOpts),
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

  let changeAsHost: () => Promise<unknown> = async () => undefined;

  function OtherSession({ kind }: { kind: 'call' | 'instant' }) {
    const [meeting] = useState(() => makeMeeting({ id: OTHER_ID, kind }));
    const state = useMeetingSession(meeting, userId);
    if (other) other.state = state;
    return null;
  }

  function Other() {
    const shown = useSyncExternalStore((l) => { otherListeners.add(l); return () => otherListeners.delete(l); }, () => other);
    return shown && <OtherSession kind={shown.kind} />;
  }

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
    opts.onState?.(sess);
    const patch = usePatchMeeting();
    changeAsHost = () => patch.mutateAsync({ id: MEETING_ID, patch: {} });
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
        <RecordingConsentControls controls={sess.consentControls} />
        <span data-testid="after-withdrawal">{String(sess.consentControls.afterWithdrawal)}</span>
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

  if (besideCall.on) other = { kind: 'call', state: null };
  const socketPromise = fakeWs.connectAndOpen();
  const view = render(
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <Other />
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
    /** The second session of the page: shown, or taken off the page with null. */
    showOther,
    other: () => other?.state ?? null,
    joinOther: () => act(async () => { await other!.state!.join({ micOn: true, cameraOn: false }); }),
    leaveOther: () => act(async () => { await other!.state!.leave(); }),
    /** A change to the meeting as the page sends it for a host; `onPatchMeeting` answers it. */
    changeAsHost: () => changeAsHost(),
    getJoinCalls: () => joinCalls,
    getConnectCalls: () => connectCalls,
    getConsentCalls: () => consentCalls,
    getStartBodies: () => startBodies,
    getLastSession: () => sessions[sessions.length - 1] ?? null,
    getSessions: () => sessions,
    rerenderMeeting(next: WithActiveRecording<MeetingDetail>) {
      currentMeeting = next;
      view.rerender(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={API_ONLY} capabilities={['meetings']}>
              <Other />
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

