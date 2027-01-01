import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { ActiveRecordingResponse, WithActiveRecording } from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import type { MediaConnectOptions, MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { resetRecordingConsent } from '../state/recordingState';
import { useMeetingSession } from '../state/useMeetingSession';

const USER_ID = 'user-1';
const HOST_ID = 'host-1';
const MEETING_ID = 'meeting-readmit-1';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:01:00.000Z';
const T3 = '2026-12-14T10:02:00.000Z';

function makeRec(id: string, updatedAt = T2): ActiveRecordingResponse {
  return { id, sessionNumber: 1, status: 'recording', startedBy: HOST_ID, startedAt: updatedAt, updatedAt, isConsentEnforced: false, isOptIn: false };
}

function makeMeeting(
  admissionState: 'pending' | 'waiting' | 'admitted' | 'rejected',
  activeRecording: ActiveRecordingResponse | null,
  updatedAt = T1
): WithActiveRecording<MeetingDetail> {
  return {
    id: MEETING_ID,
    kind: 'instant',
    status: 'live',
    title: 'Readmit Sync',
    hostId: HOST_ID,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: true,
    isLocked: false,
    startedAt: T1,
    endedAt: null,
    endReason: null,
    createdAt: T1,
    updatedAt,
    participants: [
      { userId: HOST_ID, role: 'host', admissionState: 'admitted', isConnected: true, participantId: 'p-host' },
      { userId: USER_ID, role: 'participant', admissionState, isConnected: false, participantId: 'p-user' },
    ],
    activeRecording,
  };
}

class ReadmitFakeSession implements MediaSession {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  screenCalls: boolean[] = [];
  private listeners = new Set<() => void>();
  private snap: MediaSessionSnapshot;

  constructor(options: MediaConnectOptions, roomIsRecording: boolean) {
    this.snap = {
      connection: 'connected',
      participants: [
        {
          identity: options.identity,
          userId: options.userId,
          isLocal: true,
          micOn: options.micOn,
          cameraOn: options.cameraOn,
          screenSharing: false,
          screenShareAudioOn: false,
          isSpeaking: false,
          handRaised: false,
        },
      ],
      reactions: [],
      mutedByHost: false,
      disconnectReason: null,
      isRecording: roomIsRecording,
      reconnectEpoch: 0,
    };
  }

  getSnapshot = () => this.snap;
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };
  private emit() {
    for (const l of [...this.listeners]) l();
  }
  triggerRemoved() {
    this.snap = { ...this.snap, connection: 'disconnected', disconnectReason: 'removed' };
    this.emit();
  }
  async setMicrophone(on: boolean) {
    this.micCalls.push(on);
  }
  async setCamera(on: boolean) {
    this.camCalls.push(on);
  }
  async setScreenShare(on: boolean) {
    this.screenCalls.push(on);
  }
  async setHandRaised() {}
  async sendReaction() {}
  attach = () => () => {};
  async leave() {
    this.snap = { ...this.snap, connection: 'disconnected', disconnectReason: 'left' };
    this.emit();
  }
}

function ReadmitProbe({ meeting }: { meeting: MeetingDetail }) {
  const sess = useMeetingSession(meeting, USER_ID);
  const local = sess.snapshot?.participants.find((p) => p.isLocal);
  return (
    <div>
      <span data-testid="phase">{sess.phase}</span>
      <span data-testid="reason">{sess.consentPrompt?.reason ?? 'none'}</span>
      <span data-testid="rec-id">{sess.consentPrompt?.recordingId ?? 'null'}</span>
      <span data-testid="local-tracks">
        {`${Boolean(local?.micOn)}:${Boolean(local?.cameraOn)}:${Boolean(local?.screenSharing)}:${Boolean(local?.screenShareAudioOn)}`}
      </span>
      <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>
        Join
      </button>
      <button type="button" onClick={() => void sess.acceptConsent()}>
        Stay
      </button>
      <button type="button" onClick={() => void sess.declineConsent()}>
        Leave
      </button>
    </div>
  );
}

describe('recording consent on #314 readmission after denial or removal', () => {
  beforeEach(() => {
    resetRecordingConsent();
  });
  afterEach(() => {
    cleanup();
    resetRecordingConsent();
  });

  it('denied in lobby then re-admitted while recording runs: gates Join on consent, Leave stays unjoined, Stay connects and publishes', async () => {
    const user = userEvent.setup();
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let joinError: ApiError | null = new ApiError({
      status: 409,
      code: 'meeting_not_admitted',
      message: 'Waiting for admission.',
    });
    let joinActiveRecording: ActiveRecordingResponse | null = null;
    let joinCalls = 0;
    let connectCalls = 0;
    const sessions: ReadmitFakeSession[] = [];

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          joinCalls += 1;
          if (joinError) throw joinError;
          return {
            serverUrl: 'wss://lk.local',
            token: 'tok-1',
            identity: 'p-user',
            activeRecording: joinActiveRecording,
          } as T;
        }
        return makeMeeting('admitted', joinActiveRecording) as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(opts) {
          connectCalls += 1;
          const s = new ReadmitFakeSession(opts, Boolean(joinActiveRecording));
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };

    const wrap = (m: MeetingDetail) => (
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}>
            <ReadmitProbe meeting={m} />
          </RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );

    const view = render(wrap(makeMeeting('waiting', null, T1)));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('waiting'));

    // Host denies -> rejected participant sees activeRecording: null while turned away.
    view.rerender(wrap(makeMeeting('rejected', null, T2)));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('declined'));

    // Host admits while recording r1 runs.
    const r1 = makeRec('r1', T3);
    joinError = null;
    joinActiveRecording = r1;
    view.rerender(wrap(makeMeeting('admitted', r1, T3)));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    expect(connectCalls).toBe(0);

    // Clicking Join opens consent modal with zero tracks published and no mediaAdapter.connect call.
    joinCalls = 0;
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    expect(screen.getByTestId('reason').textContent).toBe('pre_join');
    expect(screen.getByTestId('rec-id').textContent).toBe('r1');
    expect(joinCalls).toBe(0);
    expect(connectCalls).toBe(0);
    expect(screen.getByTestId('local-tracks').textContent).toBe('false:false:false:false');

    // Leave exits cleanly with zero tracks.
    await user.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    expect(connectCalls).toBe(0);

    // Join again -> Stay joins and publishes mic & camera.
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(connectCalls).toBe(1);
    expect(screen.getByTestId('local-tracks').textContent).toBe('true:true:false:false');
    fakeWs.ws.disconnect();
  });

  it('not_admitted then re-admitted with stale null detail + kicked then re-admitted into new recording r2', async () => {
    const user = userEvent.setup();
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let joinMode: 'rejected' | 'admitted_r1' | 'admitted_r2' = 'rejected';
    let connectCalls = 0;
    const sessions: ReadmitFakeSession[] = [];
    const r1 = makeRec('r1', T2);
    const r2 = makeRec('r2', T3);

    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          if (joinMode === 'rejected') {
            throw new ApiError({ status: 409, code: 'meeting_rejected', message: 'Not admitted.' });
          }
          return {
            serverUrl: 'wss://lk.local',
            token: 'tok-2',
            identity: 'p-user',
            activeRecording: joinMode === 'admitted_r1' ? r1 : r2,
          } as T;
        }
        return makeMeeting('admitted', joinMode === 'admitted_r1' ? r1 : r2) as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(opts) {
          connectCalls += 1;
          const s = new ReadmitFakeSession(opts, true);
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };

    const wrap = (m: MeetingDetail) => (
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}>
            <ReadmitProbe meeting={m} />
          </RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );

    // 1. Fresh join refused -> not_admitted; rejected detail has activeRecording: null.
    const view = render(wrap(makeMeeting('pending', null, T1)));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('not_admitted'));
    view.rerender(wrap(makeMeeting('rejected', null, T1)));
    await tick();

    // Re-admitted while detail still had activeRecording: null; POST /join reveals r1 -> post_join consent before connect!
    joinMode = 'admitted_r1';
    view.rerender(wrap(makeMeeting('admitted', null, T2)));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    expect(screen.getByTestId('reason').textContent).toBe('post_join');
    expect(screen.getByTestId('rec-id').textContent).toBe('r1');
    expect(connectCalls).toBe(0);

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(connectCalls).toBe(1);

    // 2. Host kicks participant -> rejected detail sees activeRecording: null, session ends as removed.
    view.rerender(wrap(makeMeeting('rejected', null, T2)));
    await act(async () => {
      sessions[0]!.triggerRemoved();
      await tick();
    });
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('removed'));

    // Host re-admits into new recording r2 -> offers Join without reconnecting.
    joinMode = 'admitted_r2';
    view.rerender(wrap(makeMeeting('admitted', r2, T3)));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    expect(connectCalls).toBe(1);

    // Join opens consent modal for r2, zero new connects / tracks before Stay; Leave exits cleanly; Stay connects.
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    expect(screen.getByTestId('rec-id').textContent).toBe('r2');
    expect(connectCalls).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    expect(connectCalls).toBe(1);

    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('consent'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(connectCalls).toBe(2);
    expect(screen.getByTestId('local-tracks').textContent).toBe('true:true:false:false');
    fakeWs.ws.disconnect();
  });
});
