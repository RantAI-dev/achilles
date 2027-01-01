import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { Transport, TransportRequest } from '../../../api/http';
import type { MediaConnectOptions, MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { useMeetingDetail } from '../../../api/queries/useMeetings';
import type { ActiveRecordingResponse, WithActiveRecording } from '../../../api/clients/meetingRecordings';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { applyInitialConnectRecordingGate, createSessionConsentState, evaluateReconnectConsent } from '../state/recordingConsentFlow';
import { resetRecordingConsent } from '../state/recordingState';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { useMeetingSession } from '../state/useMeetingSession';

const USER_ID = 'user-1';
const HOST_ID = 'host-1';
const MEETING_ID = 'meeting-rc-1';
const T1 = '2026-12-14T10:00:00.000Z';
const T2 = '2026-12-14T10:01:00.000Z';
const T3 = '2026-12-14T10:02:00.000Z';
const T4 = '2026-12-14T10:03:00.000Z';

function makeMeeting(activeRecording: ActiveRecordingResponse | null, updatedAt = T1): WithActiveRecording<MeetingDetail> {
  return {
    id: MEETING_ID, kind: 'instant', status: 'live', title: 'Weekly Sync', hostId: HOST_ID,
    calendarEventId: null, conversationId: null, isChatEnabled: true, isLobbyEnabled: false,
    isLocked: false, startedAt: T1, endedAt: null, endReason: null, createdAt: T1, updatedAt,
    participants: [
      { userId: HOST_ID, role: 'host', admissionState: 'admitted', isConnected: true, participantId: 'p-host' },
      { userId: USER_ID, role: 'participant', admissionState: 'admitted', isConnected: false, participantId: 'p-user' },
    ],
    activeRecording,
  };
}

function makeRec(id: string, updatedAt = T2): ActiveRecordingResponse {
  return { id, sessionNumber: 1, status: 'recording', startedBy: HOST_ID, startedAt: updatedAt, updatedAt, isConsentEnforced: false, isOptIn: false };
}

class ReconnectFakeSession implements MediaSession {
  micCalls: boolean[] = [];
  camCalls: boolean[] = [];
  screenCalls: boolean[] = [];
  micDisableDelayMs = 0;
  private listeners = new Set<() => void>();
  private snap: MediaSessionSnapshot;

  constructor(options: MediaConnectOptions, initialLocal?: Partial<{ screenSharing: boolean; screenShareAudioOn: boolean }>) {
    this.snap = {
      connection: 'connected',
      participants: [{
        identity: options.identity, userId: options.userId, isLocal: true,
        micOn: options.micOn, cameraOn: options.cameraOn,
        screenSharing: initialLocal?.screenSharing ?? false,
        screenShareAudioOn: initialLocal?.screenShareAudioOn ?? false,
        isSpeaking: false, handRaised: false,
      }],
      reactions: [], mutedByHost: false, disconnectReason: null, isRecording: true, reconnectEpoch: 0,
    };
  }
  getSnapshot = () => this.snap;
  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  private emit() { for (const l of [...this.listeners]) l(); }
  emitPatch(patch: Partial<MediaSessionSnapshot>, localPatch?: Partial<MediaSessionSnapshot['participants'][0]>) {
    this.snap = {
      ...this.snap,
      ...patch,
      ...(localPatch ? { participants: this.snap.participants.map((p) => p.isLocal ? { ...p, ...localPatch } : p) } : {}),
    };
    this.emit();
  }
  async setMicrophone(on: boolean) {
    if (!on && this.micDisableDelayMs > 0) await new Promise((r) => setTimeout(r, this.micDisableDelayMs));
    this.micCalls.push(on);
    this.snap = { ...this.snap, participants: this.snap.participants.map((p) => p.isLocal ? { ...p, micOn: on } : p) };
    this.emit();
  }
  async setCamera(on: boolean) { this.camCalls.push(on); this.snap = { ...this.snap, participants: this.snap.participants.map((p) => p.isLocal ? { ...p, cameraOn: on } : p) }; this.emit(); }
  async setScreenShare(on: boolean) {
    this.screenCalls.push(on);
    this.snap = { ...this.snap, participants: this.snap.participants.map((p) => p.isLocal ? { ...p, screenSharing: on, screenShareAudioOn: on } : p) };
    this.emit();
  }
  async setHandRaised() {}
  async sendReaction() {}
  attach = () => () => {};
  async leave() { this.snap = { ...this.snap, connection: 'disconnected', disconnectReason: 'left' }; this.emit(); }
}

describe('query-cache-bound reconnect recording verification', () => {
  beforeEach(() => { resetRecordingConsent(); });
  afterEach(() => { cleanup(); resetRecordingConsent(); });

  it('upgrades live_start to reconnect on r2 and preserves user mute made during verification', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(makeRec('r1', T2), T2);
    let pendingGet: Promise<void> | null = null;
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: detailRes.activeRecording } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) {
          if (pendingGet) await pendingGet;
          return detailRes as T;
        }
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({ async connect(o) { const s = new ReconnectFakeSession(o); sessions.push(s); return s; } }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function CacheProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      return (
        <div>
          <span data-testid="c-phase">{sess.phase}</span>
          <span data-testid="c-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="c-id">{sess.consentPrompt?.recordingId ?? 'null'}</span>
          <span data-testid="c-mic">{String(sess.consentPrompt?.willEnableMic ?? false)}</span>
          <span data-testid="c-cam">{String(sess.consentPrompt?.willEnableCamera ?? false)}</span>
          <span data-testid="c-scr">{String(sess.consentPrompt?.screenShareStopped ?? false)}</span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>Join</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings', 'meetings.host', 'meetings.recording']}>
          <RuntimeProvider runtime={runtime}><CacheProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('c-reason').textContent).toBe('pre_join'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('c-phase').textContent).toBe('connected'));
    const s = sessions[0]!;
    await act(async () => { await s.setScreenShare(true); });
    s.micCalls.length = 0; s.camCalls.length = 0; s.screenCalls.length = 0;

    // Reconnect finding r2 via query cache must show reconnect prompt (not live_start) and restore mic/cam on Stay.
    s.micDisableDelayMs = 30;
    detailRes = makeMeeting(makeRec('r2', T3), T3);
    await act(async () => { s.emitPatch({ reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('c-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('c-id').textContent).toBe('r2');
    s.micDisableDelayMs = 0;
    expect(screen.getByTestId('c-mic').textContent).toBe('true');
    expect(screen.getByTestId('c-cam').textContent).toBe('true');
    expect(screen.getByTestId('c-scr').textContent).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('c-reason').textContent).toBe('none'));
    expect(s.micCalls).toContain(true);
    expect(s.camCalls).toContain(true);

    // User mutes mic & cam while getMeeting is in flight -> Stay for r3 must NOT re-enable them.
    s.micCalls.length = 0; s.camCalls.length = 0;
    detailRes = makeMeeting(makeRec('r3', T4), T4);
    let releaseGet!: () => void;
    pendingGet = new Promise<void>((r) => { releaseGet = r; });
    await act(async () => { s.emitPatch({ reconnectEpoch: 2, isRecording: true }); await tick(); });
    await act(async () => { await s.setMicrophone(false); await s.setCamera(false); });
    s.micCalls.length = 0; s.camCalls.length = 0;
    await act(async () => { releaseGet(); pendingGet = null; await tick(); });
    await waitFor(() => expect(screen.getByTestId('c-id').textContent).toBe('r3'));
    expect(screen.getByTestId('c-reason').textContent).toBe('reconnect');
    expect(screen.getByTestId('c-mic').textContent).toBe('false');
    expect(screen.getByTestId('c-cam').textContent).toBe('false');
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('c-reason').textContent).toBe('none'));
    expect(s.micCalls).not.toContain(true);
    expect(s.camCalls).not.toContain(true);
    fakeWs.ws.disconnect();
  });

  it('treats active screenShareAudioOn as screen share on reconnect: disables via setScreenShare(false) before Stay and reports screenShareStopped', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(makeRec('r1', T2), T2);
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: detailRes.activeRecording } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) return detailRes as T;
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({ async connect(o) { const s = new ReconnectFakeSession(o); sessions.push(s); return s; } }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function ScreenAudioProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      const local = sess.snapshot?.participants.find((p) => p.isLocal);
      return (
        <div>
          <span data-testid="sa-phase">{sess.phase}</span>
          <span data-testid="sa-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="sa-scr">{String(sess.consentPrompt?.screenShareStopped ?? false)}</span>
          <span data-testid="sa-audio">{String(local?.screenShareAudioOn ?? false)}</span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: false })}>Join</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings', 'meetings.host', 'meetings.recording']}>
          <RuntimeProvider runtime={runtime}><ScreenAudioProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('sa-reason').textContent).toBe('pre_join'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('sa-phase').textContent).toBe('connected'));

    const s = sessions[0]!;
    await act(async () => { s.emitPatch({}, { screenSharing: false, screenShareAudioOn: true }); await tick(); });
    s.screenCalls.length = 0;

    // Reconnect into new unconsented r2: screenShareAudioOn must trigger setScreenShare(false) and screenShareStopped: true.
    detailRes = makeMeeting(makeRec('r2', T3), T3);
    await act(async () => { s.emitPatch({ reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('sa-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('sa-scr').textContent).toBe('true');
    await waitFor(() => expect(s.screenCalls).toEqual([false]));
    expect(screen.getByTestId('sa-audio').textContent).toBe('false');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('sa-reason').textContent).toBe('none'));
    expect(s.screenCalls).toEqual([false]);
    fakeWs.ws.disconnect();
  });

  it('preserves user mute made while reconnecting before WS recording frame and Reconnected, so Stay keeps mic OFF', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(null, T1);
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: null } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) return detailRes as T;
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(o) {
          const s = new ReconnectFakeSession(o);
          s.emitPatch({ isRecording: false });
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function ReconnectingMuteProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      return (
        <div>
          <span data-testid="rm-phase">{sess.phase}</span>
          <span data-testid="rm-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="rm-mic">{String(sess.consentPrompt?.willEnableMic ?? false)}</span>
          <span data-testid="rm-cam">{String(sess.consentPrompt?.willEnableCamera ?? false)}</span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>Join</button>
          <button type="button" onClick={() => void sess.session?.setMicrophone(false)}>MuteMic</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}><ReconnectingMuteProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('rm-phase').textContent).toBe('connected'));

    const s = sessions[0]!;
    s.micCalls.length = 0;
    s.camCalls.length = 0;

    // 1. LiveKit enters reconnecting, user mutes mic via exposed session control, then recording starts -> Reconnected.
    await act(async () => { s.emitPatch({ connection: 'reconnecting' }); await tick(); });
    await user.click(screen.getByRole('button', { name: 'MuteMic' }));
    await tick();
    detailRes = makeMeeting(makeRec('r-rec-mute', T2), T2);
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    await act(async () => {
      s.emitPatch({ connection: 'connected', reconnectEpoch: 1, isRecording: true });
      await tick();
    });
    await waitFor(() => expect(screen.getByTestId('rm-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('rm-mic').textContent).toBe('false');
    expect(screen.getByTestId('rm-cam').textContent).toBe('true');

    s.micCalls.length = 0;
    s.camCalls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('rm-reason').textContent).toBe('none'));
    expect(s.micCalls).not.toContain(true);
    expect(s.camCalls).toContain(true);
    fakeWs.ws.disconnect();
  });

  it('disables pending screenShare+audio and mic resolving while reconnect or connect_race prompt is open, and guards stale mount after applyInitialConnectRecordingGate', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(makeRec('r1', T2), T2);
    let pendingGet: Promise<void> | null = null;
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: detailRes.activeRecording } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) {
          if (pendingGet) await pendingGet;
          return detailRes as T;
        }
        return { data: [], nextCursor: null } as T;
      },
    };
    let nextInitialShare = false;
    let nextMicDelay = 0;
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(o) {
          const s = new ReconnectFakeSession(o, nextInitialShare ? { screenSharing: true, screenShareAudioOn: true } : undefined);
          s.micDisableDelayMs = nextMicDelay;
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function PendingCaptureProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      const local = sess.snapshot?.participants.find((p) => p.isLocal);
      return (
        <div>
          <span data-testid="pc-phase">{sess.phase}</span>
          <span data-testid="pc-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="pc-id">{sess.consentPrompt?.recordingId ?? 'null'}</span>
          <span data-testid="pc-tracks">
            {`${Boolean(local?.micOn)}:${Boolean(local?.cameraOn)}:${Boolean(local?.screenSharing)}:${Boolean(local?.screenShareAudioOn)}`}
          </span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: false })}>Join</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
        </div>
      );
    }
    const view = render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}><PendingCaptureProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('pc-reason').textContent).toBe('pre_join'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('pc-phase').textContent).toBe('connected'));

    const s = sessions[0]!;
    s.micCalls.length = 0;
    s.screenCalls.length = 0;

    // r1 -> r2 verification in flight: pending capture resolves during verification and after reconnect prompt opens.
    detailRes = makeMeeting(makeRec('r2', T3), T3);
    let releaseGet!: () => void;
    pendingGet = new Promise<void>((r) => { releaseGet = r; });
    await act(async () => { s.emitPatch({ reconnectEpoch: 1, isRecording: true }); await tick(); });
    // Pending screenShare(true) with audio resolves during verification -> must be disabled once r2 confirms.
    await act(async () => { await s.setScreenShare(true); await tick(); });
    s.screenCalls.length = 0;
    await act(async () => { releaseGet(); pendingGet = null; await tick(); });
    await waitFor(() => expect(screen.getByTestId('pc-id').textContent).toBe('r2'));
    expect(screen.getByTestId('pc-reason').textContent).toBe('reconnect');
    await waitFor(() => expect(s.screenCalls).toEqual([false]));
    expect(screen.getByTestId('pc-tracks').textContent).toBe('false:false:false:false');

    // Late pending setMicrophone(true) and setScreenShare(true) resolving while reconnect prompt is open -> immediately disabled.
    s.micCalls.length = 0;
    s.screenCalls.length = 0;
    await act(async () => {
      s.emitPatch({}, { micOn: true, screenSharing: true, screenShareAudioOn: true });
      await tick();
    });
    await waitFor(() => expect(s.micCalls).toEqual([false]));
    await waitFor(() => expect(s.screenCalls.length).toBeGreaterThanOrEqual(1));
    expect(s.screenCalls.every((v) => v === false)).toBe(true);
    expect(screen.getByTestId('pc-tracks').textContent).toBe('false:false:false:false');

    // Also verify connect_race prompt open disables any resolving local capture immediately.
    const connectRaceDecision = evaluateReconnectConsent({
      meeting: makeMeeting(makeRec('r2', T3), T3),
      epoch: 0,
      snapshot: {
        connection: 'connected',
        participants: [{
          identity: 'p-user', userId: USER_ID, isLocal: true,
          micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: true,
          isSpeaking: false, handRaised: false,
        }],
        reactions: [], mutedByHost: false, disconnectReason: null, isRecording: true, reconnectEpoch: 0,
      },
      livekitToken: null,
      tracker: { runId: 1, prevRecording: true, prevReconnectEpoch: 0, boundByRun: new Map() },
      reconnectIncremented: false,
      hasOpenPrompt: true,
      openPromptReason: 'connect_race',
      prevMedia: { micOn: true, cameraOn: false, screenSharing: false },
    });
    expect(connectRaceDecision.shouldDisableLocal).toEqual({ mic: true, camera: false, screenShare: true });

    // Also verify evaluateReconnectConsent passes local to resolveReconnectMediaBase when prevMedia is null.
    const fallbackDecision = evaluateReconnectConsent({
      meeting: makeMeeting(makeRec('r2', T3), T3),
      epoch: 0,
      snapshot: {
        connection: 'connected',
        participants: [{
          identity: 'p-user', userId: USER_ID, isLocal: true,
          micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: true,
          isSpeaking: false, handRaised: false,
        }],
        reactions: [], mutedByHost: false, disconnectReason: null, isRecording: true, reconnectEpoch: 2,
      },
      livekitToken: null,
      tracker: { runId: 1, prevRecording: true, prevReconnectEpoch: 1, boundByRun: new Map() },
      reconnectIncremented: true,
      hasOpenPrompt: false,
      prevMedia: null,
    });
    expect(fallbackDecision.prompt?.willEnableMic).toBe(true);
    expect(fallbackDecision.prompt?.screenShareStopped).toBe(true);

    view.unmount();

    // Stale mount guard after await applyInitialConnectRecordingGate: unmounting mid-gate leaves and disconnects nextSession.
    resetRecordingConsent();
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    detailRes = makeMeeting(null, T1);
    qc2.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    nextInitialShare = true;
    nextMicDelay = 40;
    let leaveCount = 0;
    const runtime2: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(o) {
          const s2 = new ReconnectFakeSession(o, { screenSharing: true, screenShareAudioOn: true });
          s2.micDisableDelayMs = nextMicDelay;
          const origLeave = s2.leave.bind(s2);
          s2.leave = async () => { leaveCount += 1; return origLeave(); };
          sessions.push(s2);
          return s2;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    const v2 = render(
      <QueryClientProvider client={qc2}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime2}><PendingCaptureProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(sessions).toHaveLength(2));
    v2.unmount();
    await new Promise((r) => setTimeout(r, 60));
    expect(leaveCount).toBe(1);

    // Direct staleness check: applyInitialConnectRecordingGate must not write pendingConnectRestore when isStale() becomes true after await.
    const staleConsent = createSessionConsentState();
    const staleSession = new ReconnectFakeSession({
      serverUrl: 'wss://lk.local', token: 'tok', identity: 'p-user', userId: USER_ID,
      meetingId: MEETING_ID, micOn: true, cameraOn: true,
    });
    staleSession.micDisableDelayMs = 20;
    let staleFlag = false;
    const gatePromise = applyInitialConnectRecordingGate({
      session: staleSession,
      meeting: makeMeeting(makeRec('r-stale', T2), T2),
      meetingId: MEETING_ID,
      epoch: 0,
      prefs: { micOn: true, cameraOn: true },
      consent: staleConsent,
      detailFetched: null,
      isStale: () => staleFlag,
    });
    staleFlag = true;
    expect(await gatePromise).toBeNull();
    expect(staleConsent.pendingConnectRestore).toBeNull();
    fakeWs.ws.disconnect();
  });

  it('restores mic and camera after LiveKit republishAllTracks transient false during reconnecting (with/without live_start and mid-republish recording)', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(null, T1);
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: detailRes.activeRecording } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) return detailRes as T;
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(o) {
          const s = new ReconnectFakeSession(o);
          s.emitPatch({ isRecording: false });
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function RepublishProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      return (
        <div>
          <span data-testid="rp-phase">{sess.phase}</span>
          <span data-testid="rp-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="rp-mic">{String(sess.consentPrompt?.willEnableMic ?? false)}</span>
          <span data-testid="rp-cam">{String(sess.consentPrompt?.willEnableCamera ?? false)}</span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>Join</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
          <button type="button" onClick={() => void sess.leave()}>Leave</button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}><MeetingRosterSync /><RepublishProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );

    // Case A1: republishAllTracks unpublishes while reconnecting with NO prompt open and NO recording yet -> Reconnected into recording restores mic & camera.
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('rp-phase').textContent).toBe('connected'));
    const s0 = sessions[0]!;
    await act(async () => { s0.emitPatch({ connection: 'reconnecting' }); await tick(); });
    await act(async () => { s0.emitPatch({ connection: 'reconnecting' }, { micOn: false, cameraOn: false }); await tick(); });
    expect(screen.getByTestId('rp-reason').textContent).toBe('none');
    detailRes = makeMeeting(makeRec('r-repub-0', T2), T2);
    await act(async () => { s0.emitPatch({ connection: 'connected', reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('rp-mic').textContent).toBe('true');
    expect(screen.getByTestId('rp-cam').textContent).toBe('true');
    s0.micCalls.length = 0; s0.camCalls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('none'));
    expect(s0.micCalls).toContain(true);
    expect(s0.camCalls).toContain(true);
    await user.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.getByTestId('rp-phase').textContent).toBe('idle'));

    // Case A2: republishAllTracks unpublishes while reconnecting with NO prompt open, recording arrives between unpublish and republish.
    detailRes = makeMeeting(null, T1);
    await act(async () => { await qc.refetchQueries({ queryKey: meetingKeys.detail(0, MEETING_ID) }); await tick(); });
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('rp-phase').textContent).toBe('connected'));
    const s1 = sessions[1]!;
    await act(async () => { s1.emitPatch({ connection: 'reconnecting' }); await tick(); });
    // Transient LocalTrackUnpublished sets micOn: false, cameraOn: false while connection is still reconnecting.
    await act(async () => { s1.emitPatch({ connection: 'reconnecting' }, { micOn: false, cameraOn: false }); await tick(); });
    // Recording arrives between unpublish and republish.
    detailRes = makeMeeting(makeRec('r-repub-1', T2), T2);
    await act(async () => { qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes); await tick(); });
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('live_start'));
    // Reconnected fires while tracks are still unpublished / suppressed -> reconnect prompt MUST still show mic & camera restore!
    await act(async () => { s1.emitPatch({ connection: 'connected', reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('rp-mic').textContent).toBe('true');
    expect(screen.getByTestId('rp-cam').textContent).toBe('true');
    s1.micCalls.length = 0; s1.camCalls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('none'));
    expect(s1.micCalls).toContain(true);
    expect(s1.camCalls).toContain(true);
    await user.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.getByTestId('rp-phase').textContent).toBe('idle'));

    // Case B: live_start is ALREADY open when reconnecting + republishAllTracks transient false fires (and republishes before Reconnected).
    detailRes = makeMeeting(null, T1);
    await act(async () => { await qc.refetchQueries({ queryKey: meetingKeys.detail(0, MEETING_ID) }); await tick(); });
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('rp-phase').textContent).toBe('connected'));
    const s2 = sessions[2]!;
    detailRes = makeMeeting(makeRec('r-repub-2', T3), T3);
    await act(async () => { qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes); await tick(); });
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('live_start'));
    await act(async () => { s2.emitPatch({ connection: 'reconnecting' }, { micOn: false, cameraOn: false }); await tick(); });
    await act(async () => { s2.emitPatch({ connection: 'connected', reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('rp-mic').textContent).toBe('true');
    expect(screen.getByTestId('rp-cam').textContent).toBe('true');
    s2.micCalls.length = 0; s2.camCalls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('rp-reason').textContent).toBe('none'));
    expect(s2.micCalls).toContain(true);
    expect(s2.camCalls).toContain(true);
    fakeWs.ws.disconnect();
  });

  it('keeps mic OFF on Stay after explicit session.setMicrophone(false) during reconnecting when recording is already known via WS, while restoring camera', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(null, T1);
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: null } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) return detailRes as T;
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(o) {
          const s = new ReconnectFakeSession(o);
          s.emitPatch({ isRecording: false });
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function ExplicitMuteWithWsProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      return (
        <div>
          <span data-testid="em-phase">{sess.phase}</span>
          <span data-testid="em-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="em-mic">{String(sess.consentPrompt?.willEnableMic ?? false)}</span>
          <span data-testid="em-cam">{String(sess.consentPrompt?.willEnableCamera ?? false)}</span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>Join</button>
          <button type="button" onClick={() => void sess.session?.setMicrophone(false)}>MuteMic</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}><ExplicitMuteWithWsProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('em-phase').textContent).toBe('connected'));

    const s = sessions[0]!;
    // Reconnecting begins, WS recording arrives (live_start opens), then user explicitly mutes mic via session.setMicrophone(false).
    await act(async () => { s.emitPatch({ connection: 'reconnecting' }); await tick(); });
    detailRes = makeMeeting(makeRec('r-ws-mute', T2), T2);
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    await waitFor(() => expect(screen.getByTestId('em-reason').textContent).toBe('live_start'));
    await user.click(screen.getByRole('button', { name: 'MuteMic' }));
    await tick();

    await act(async () => { s.emitPatch({ connection: 'connected', reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('em-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('em-mic').textContent).toBe('false');
    expect(screen.getByTestId('em-cam').textContent).toBe('true');

    s.micCalls.length = 0; s.camCalls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('em-reason').textContent).toBe('none'));
    expect(s.micCalls).not.toContain(true);
    expect(s.camCalls).toContain(true);
    fakeWs.ws.disconnect();
  });

  it('isRecordingConsented returns false and suppresses setMicrophone/setCamera while connect_race or reconnect prompt is open until Stay', async () => {
    const user = userEvent.setup();
    let detailRes = makeMeeting(null, T1);
    const fakeWs = createFakeBrowserWs();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    const connectOpts: MediaConnectOptions[] = [];
    const sessions: ReconnectFakeSession[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok-1', identity: 'p-user', activeRecording: null } as T;
        }
        if (req.method === 'GET' && req.path === `/v1/meetings/${MEETING_ID}`) return detailRes as T;
        return { data: [], nextCursor: null } as T;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => Promise.resolve(new Response()) },
      mediaAdapter: () => ({
        async connect(o) {
          connectOpts.push(o);
          const s = new ReconnectFakeSession(o);
          const origMic = s.setMicrophone.bind(s);
          const origCam = s.setCamera.bind(s);
          s.setMicrophone = async (on) => {
            if (on && o.isRecordingConsented && !o.isRecordingConsented(s.getSnapshot().isRecording)) return;
            return origMic(on);
          };
          s.setCamera = async (on) => {
            if (on && o.isRecordingConsented && !o.isRecordingConsented(s.getSnapshot().isRecording)) return;
            return origCam(on);
          };
          sessions.push(s);
          return s;
        },
      }),
      setActingUser: () => {},
      resetDemo: () => {},
    };
    function PromptGateProbe() {
      const { data } = useMeetingDetail(MEETING_ID);
      const sess = useMeetingSession(data, USER_ID);
      const local = sess.snapshot?.participants.find((p) => p.isLocal);
      return (
        <div>
          <span data-testid="pg-reason">{sess.consentPrompt?.reason ?? 'none'}</span>
          <span data-testid="pg-tracks">{`${Boolean(local?.micOn)}:${Boolean(local?.cameraOn)}`}</span>
          <button type="button" onClick={() => void sess.join({ micOn: true, cameraOn: true })}>Join</button>
          <button type="button" onClick={() => void sess.session?.setMicrophone(true)}>UnmuteMic</button>
          <button type="button" onClick={() => void sess.session?.setCamera(true)}>EnableCam</button>
          <button type="button" onClick={() => void sess.acceptConsent()}>Stay</button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={qc}>
        <AccessProvider config={API_ONLY} capabilities={['meetings']}>
          <RuntimeProvider runtime={runtime}><PromptGateProbe /></RuntimeProvider>
        </AccessProvider>
      </QueryClientProvider>
    );

    // 1. connect_race prompt open: isRecordingConsented must return false even with roomIsRecording=false (and meeting detail null).
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('pg-reason').textContent).toBe('connect_race'));
    const checkConsent = connectOpts[0]!.isRecordingConsented!;
    expect(checkConsent(false)).toBe(false);
    expect(checkConsent(true)).toBe(false);
    await user.click(screen.getByRole('button', { name: 'UnmuteMic' }));
    await user.click(screen.getByRole('button', { name: 'EnableCam' }));
    expect(screen.getByTestId('pg-tracks').textContent).toBe('false:false');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('pg-reason').textContent).toBe('none'));
    expect(checkConsent(true)).toBe(true);
    expect(screen.getByTestId('pg-tracks').textContent).toBe('true:true');

    // 2. reconnect prompt open: isRecordingConsented must return false even if roomIsRecording=false or detail updates before Stay.
    const s = sessions[0]!;
    detailRes = makeMeeting(makeRec('r-gate-2', T3), T3);
    qc.setQueryData(meetingKeys.detail(0, MEETING_ID), detailRes);
    await act(async () => { s.emitPatch({ reconnectEpoch: 1, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('pg-reason').textContent).toBe('reconnect'));
    expect(checkConsent(false)).toBe(false);
    expect(checkConsent(true)).toBe(false);
    await user.click(screen.getByRole('button', { name: 'UnmuteMic' }));
    await user.click(screen.getByRole('button', { name: 'EnableCam' }));
    expect(screen.getByTestId('pg-tracks').textContent).toBe('false:false');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('pg-reason').textContent).toBe('none'));
    expect(checkConsent(true)).toBe(true);
    expect(screen.getByTestId('pg-tracks').textContent).toBe('true:true');
    fakeWs.ws.disconnect();
  });
});
