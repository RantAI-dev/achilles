import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import type { FeatureKey } from '../../../api/access';
import { tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingDetail, MeetingResponse } from '../../../api/clients/meetings';
import {
  triggerRecordingDownload,
  type MeetingRecordingResponse,
  type WithActiveRecording,
} from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { useMeetingRecordings } from '../../../api/queries/useMeetingRecordings';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import type { MeetingRecordingChangedFrame } from '../state/recordingFrame';
import {
  advanceLivekitRun, buildConsentPrompt, createLivekitRunTracker, evaluateConnectedRecording, resolveConsentAcceptance,
} from '../state/recordingConsentFlow';
import {
  hasRecordingConsent, markRecordingConsented, recordRecordingChange, resetRecordingConsent,
} from '../state/recordingState';
import {
  HOST_ID, MEETING_ID, T1, T2, USER_ID, createHarness, makeActiveRec, makeMeeting, wsRec,
} from './recordingConsentHarness';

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

  it('already connected when recording starts: prompts non-initiating participant, asks again once the recording has a name, and holds initiating host tab for its own id only', async () => {
    const user = userEvent.setup();
    const unexpected: string[] = [];

    // 1) Non-initiating participant with LiveKit flag arriving first -> Stay -> WS rec-1 arrives -> the notice asks about rec-1.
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

    // The Stay was for a recording without a name, so it is no answer for rec-lk-1.
    await guest.receiveWs(wsRec('ev-rec-1', 'rec-lk-1', 'recording'));
    expect(screen.getByTestId('prompt-id').textContent).toBe('rec-lk-1');
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    expect(screen.getByTestId('effective-id').textContent).toBe('rec-lk-1');

    // A NEW recording (rec-lk-2) after rec-lk-1 stops DOES prompt, and Leave disconnects.
    await guest.receiveWs(
      wsRec('ev-rec-1-end', 'rec-lk-1', 'processing', '2026-12-14T10:02:00.000Z', {
        endedAt: '2026-12-14T10:02:00.000Z',
        endReason: 'host_stopped',
      })
    );
    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: false });
    });
    await guest.receiveWs(
      wsRec('ev-rec-2', 'rec-lk-2', 'starting', '2026-12-14T10:03:00.000Z', {
        startedAt: '2026-12-14T10:03:00.000Z',
      })
    );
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
    await host.receiveWs(
      wsRec('ev-host-1', 'rec-host-own', 'recording', '2026-12-14T10:04:00.000Z', {
        startedAt: '2026-12-14T10:04:00.000Z',
      })
    );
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
    await host.receiveWs(
      wsRec('ev-host-fail', 'rec-host-own', 'failed', '2026-12-14T10:05:00.000Z', {
        startedAt: '2026-12-14T10:04:00.000Z',
        endedAt: '2026-12-14T10:05:00.000Z',
        endReason: 'egress_lost',
      })
    );
    expect(unexpected).toHaveLength(1);
    expect(unexpected[0]).toContain('recorder left');

    // If a DIFFERENT recordingId starts later, even the host is prompted.
    await host.receiveWs(
      wsRec('ev-other', 'rec-other-tab', 'recording', '2026-12-14T10:06:00.000Z', {
        startedAt: '2026-12-14T10:06:00.000Z',
      })
    );
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-other-tab'));
    host.stop();
  });

  it('reconnect into unconsented recording: disables mic/cam/screen before Stay, restores mic (unless mutedByHost) & cam, keeps screen share off', async () => {
    const user = userEvent.setup();
    let running = makeActiveRec('rec-reconn-1');
    const h = createHarness({ meeting: makeMeeting(), onGetMeeting: () => makeMeeting({ activeRecording: running }) });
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
    // Once with the snapshot after the cut, and once more when the notice opens.
    expect(sess.micCalls).toEqual([false, false]);
    expect(sess.camCalls).toEqual([false, false]);
    expect(sess.screenCalls).toEqual([false, false]);
    expect(screen.getByTestId('prompt-mic').textContent).toBe('true');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');
    expect(screen.getByTestId('prompt-screen').textContent).toBe('true');

    // Stay restores mic & cam, leaves screen share off.
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(sess.micCalls).toEqual([false, false, true]);
    expect(sess.camCalls).toEqual([false, false, true]);
    expect(sess.screenCalls).toEqual([false, false]);
    expect(screen.getByTestId('local-screen').textContent).toBe('false');

    // First recording ends before a second recording starts while disconnected.
    await act(async () => {
      sess.emitPatch({ isRecording: false });
    });

    // Now simulate second reconnect into a new recording where host muted the user.
    sess.micCalls.length = 0;
    sess.camCalls.length = 0;
    running = makeActiveRec('rec-reconn-2', 'recording', '2026-12-14T10:07:00.000Z');
    await h.receiveWs(
      wsRec('ev-rec-reconn-2', 'rec-reconn-2', 'recording', '2026-12-14T10:07:00.000Z', {
        startedAt: '2026-12-14T10:07:00.000Z',
      })
    );
    await act(async () => {
      sess.emitPatch({ reconnectEpoch: 2, isRecording: true, mutedByHost: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('prompt-mic').textContent).toBe('false');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(sess.micCalls).toEqual([false, false]); // NOT re-enabled because mutedByHost
    expect(sess.camCalls).toEqual([false, false, true]);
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

    await h.receiveWs(wsRec('ev-sync-1', 'rec-sync', 'recording'));

    const cachedDetail = h.qc.getQueryData<WithActiveRecording<MeetingDetail>>(
      meetingKeys.detail(0, MEETING_ID)
    );
    expect(cachedDetail?.activeRecording?.id).toBe('rec-sync');

    // Older frame is ignored (never downgrades activeRecording).
    await h.receiveWs(
      wsRec('ev-sync-old', 'rec-older', 'ready', T1, {
        startedAt: T1,
        endedAt: T1,
        endReason: 'host_stopped',
      })
    );
    expect(
      h.qc.getQueryData<WithActiveRecording<MeetingDetail>>(meetingKeys.detail(0, MEETING_ID))
        ?.activeRecording?.id
    ).toBe('rec-sync');

    invalidated.length = 0;
    await h.receiveWs({
      type: 'event',
      event: {
        id: 'ev-ready', type: 'meeting.recording_ready', occurredAt: T2, tenantId: 'org-1',
        data: {
          meetingId: MEETING_ID,
          recording: {
            id: 'rec-sync', meetingId: MEETING_ID, sessionNumber: 1, status: 'ready',
            startedBy: HOST_ID, startedAt: T2, endedAt: T2, endReason: 'host_stopped',
            durationSeconds: 30, sizeBytes: 1024, contentType: 'video/mp4', createdAt: T2, updatedAt: T2,
            isDeletable: true, isDelayed: false, expectedReadyAt: null, hasMissingPeople: false, hasMissingPictures: false,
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

  it('late joiner Stay publishes in recording room, WS starting gates post_join & connect(), and connect_race follows r1->r2, so that one Stay is for r2', async () => {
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
    // The fresh detail is a fetched one: a bare write into the cache says nothing about the recording.
    await act(() => h.qc.fetchQuery({ queryKey: meetingKeys.detail(0, MEETING_ID), queryFn: async () => makeMeeting({ activeRecording: null, updatedAt: T1 }), staleTime: 0 }));
    h.rerenderMeeting(makeMeeting({ activeRecording: null, updatedAt: T1 }));
    await waitFor(() => expect(screen.getByTestId('effective-active').textContent).toBe('false'));
    h.stop();
  });

  it('round-2 #1: null-id live_start does not arm livekitToken if r1 processing arrived before Stay, so r2 prompts', async () => {
    const user = userEvent.setup();
    const T3 = '2026-12-14T10:02:00.000Z';
    const h = createHarness({ meeting: makeMeeting() });
    await h.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    await act(async () => { h.getLastSession()!.emitPatch({ isRecording: true }); });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));
    await h.receiveWs(wsRec('e-proc', 'r1', 'processing', T2, { startedAt: T1, endedAt: T2, endReason: 'host_stopped' }));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await h.receiveWs(wsRec('e-r2', 'r2', 'starting', T3, { startedAt: T3, sessionNumber: 2 }));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('r2'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start');
    h.stop();
  });

  it('round-2 #2: Stay on post_join with initialMediaRecording enables mic & camera with no second prompt', async () => {
    const user = userEvent.setup();
    const h = createHarness({
      meeting: makeMeeting({ activeRecording: null }),
      initialMediaRecording: true,
      onJoin: (n) => ({ serverUrl: 'wss://livekit.local', token: `tok-${n}`, identity: 'u1', activeRecording: makeActiveRec('rec-pj') }),
    });
    await h.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('post_join'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    expect(screen.getByTestId('local-mic').textContent).toBe('true');
    expect(screen.getByTestId('local-cam').textContent).toBe('true');
    h.stop();
  });

  it('round-2 #3 & #4: reconnect preserves screen share when r1 confirmed, disables on r2, and freezes preReconnectMedia during in-flight getMeeting', async () => {
    const user = userEvent.setup();
    const T3 = '2026-12-14T10:02:00.000Z';
    let resolveGet!: (m: WithActiveRecording<MeetingDetail>) => void;
    let mode: 'r1' | 'r3' | 'defer' = 'r1';
    const h = createHarness({
      meeting: makeMeeting({ activeRecording: makeActiveRec('r1') }),
      onGetMeeting: () => {
        if (mode === 'r1') return makeMeeting({ activeRecording: makeActiveRec('r1') });
        if (mode === 'r3') return makeMeeting({ activeRecording: makeActiveRec('r3', 'recording', T3) });
        return new Promise((r) => { resolveGet = r; });
      },
    });
    await h.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    const s = h.getLastSession()!;
    await act(async () => { await s.setScreenShare(true); });
    s.micCalls.length = 0; s.camCalls.length = 0; s.screenCalls.length = 0;

    // #3a: r1 confirmed -> mic, cam, screenShare untouched.
    await act(async () => { s.emitPatch({ reconnectEpoch: 1, isRecording: true }); await tick(); });
    expect(s.micCalls).toEqual([]); expect(s.camCalls).toEqual([]); expect(s.screenCalls).toEqual([]);
    expect(screen.getByTestId('local-screen').textContent).toBe('true');

    // #4: second reconnect while getMeeting is in flight with transient false local flags keeps preReconnectMedia frozen.
    mode = 'defer';
    await act(async () => { s.emitPatch({ reconnectEpoch: 2, isRecording: true }); });
    const firstResolve = resolveGet;
    await act(async () => { s.emitPatch({ reconnectEpoch: 3, isRecording: true }, { micOn: false, cameraOn: false, screenSharing: false }); });
    await act(async () => {
      firstResolve(makeMeeting({ activeRecording: makeActiveRec('r1') }));
      resolveGet(makeMeeting({ activeRecording: makeActiveRec('r2', 'recording', T3) }));
      await tick();
    });
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('r2'));
    expect(screen.getByTestId('prompt-mic').textContent).toBe('true');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');
    expect(screen.getByTestId('prompt-screen').textContent).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));

    // #3b: consented to r2 with screen share back on, reconnect returns new unconsented r3 -> disables mic, cam, and screenShare.
    await act(async () => { await s.setScreenShare(true); });
    s.micCalls.length = 0; s.camCalls.length = 0; s.screenCalls.length = 0;
    mode = 'r3';
    await act(async () => { s.emitPatch({ reconnectEpoch: 4, isRecording: true }); await tick(); });
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('r3'));
    expect(s.micCalls).toEqual([false]); expect(s.camCalls).toEqual([false]); expect(s.screenCalls).toEqual([false]);
    expect(screen.getByTestId('prompt-screen').textContent).toBe('true');
    h.stop();
  });

  it('round-2 #5 & #6: disconnect resets runTracker/livekitToken before rejoin, and adapter isRecordingConsented honors livekitToken & boundByRun', async () => {
    const user = userEvent.setup();
    const T3 = '2026-12-14T10:02:00.000Z';
    let nextRec = false;
    const h = createHarness({ meeting: makeMeeting(), initialMediaRecording: () => nextRec });
    await h.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));
    await act(async () => { h.getLastSession()!.emitPatch({ isRecording: true }); });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    // #6: LiveKit-only consent and r1 processing teardown keep isRecordingConsented(true) true.
    expect(h.getConnectCalls()[0].isRecordingConsented?.(true)).toBe(true);
    await h.receiveWs(wsRec('e5-1', 'r1', 'recording'));
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await h.receiveWs(wsRec('e5-2', 'r1', 'processing', T3, { endReason: 'host_stopped', endedAt: T3 }));
    // The event makes the page fetch the meeting again, and that answer says that nothing is being recorded.
    expect(h.getConnectCalls()[0].isRecordingConsented?.(true)).toBe(false);
    await act(async () => {
      await h.qc.fetchQuery({ queryKey: meetingKeys.detail(0, MEETING_ID), queryFn: async () => makeMeeting(), staleTime: 0 });
    });
    expect(h.getConnectCalls()[0].isRecordingConsented?.(true)).toBe(true);
    // #5: Network disconnect -> r1 ends -> rejoin recording room without id MUST show connect_race prompt without false error.
    await act(async () => { h.getLastSession()!.emitPatch({ disconnectReason: 'connection_lost' }); });
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    nextRec = true;
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('connect_race'));
    expect(screen.getByTestId('error').textContent).toBe('');
    h.stop();
  });

  it('round-2 #7 & #8: reconnect during connect_race preserves mic/cam on Stay, and unexpected end processing->ready notifies host once', async () => {
    const user = userEvent.setup();
    const T3 = '2026-12-14T10:02:00.000Z';
    const h7 = createHarness({
      meeting: makeMeeting(), initialMediaRecording: true,
      onGetMeeting: () => makeMeeting({ activeRecording: makeActiveRec('r7') }),
    });
    await h7.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('connect_race'));
    await act(async () => { h7.getLastSession()!.emitPatch({ reconnectEpoch: 1, isRecording: true }); });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('reconnect'));
    expect(screen.getByTestId('prompt-mic').textContent).toBe('true');
    expect(screen.getByTestId('prompt-cam').textContent).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(screen.getByTestId('local-mic').textContent).toBe('true');
    expect(screen.getByTestId('local-cam').textContent).toBe('true');
    h7.stop(); cleanup(); resetRecordingConsent();

    const unexpected: string[] = [];
    const h8 = createHarness({ meeting: makeMeeting(), currentUserId: HOST_ID, isHost: true, onUnexpectedEnd: (m) => unexpected.push(m) });
    await h8.openSocket();
    await h8.receiveWs(wsRec('e8-1', 'r-err', 'processing', T2, { endReason: 'egress_lost', endedAt: T2 }));
    await h8.receiveWs(wsRec('e8-2', 'r-err', 'ready', T3, { endReason: 'egress_lost', endedAt: T2 }));
    expect(unexpected).toHaveLength(1);
    h8.stop();
  });

  it('live_start prompt closes when the recording fails', async () => {
    const user = userEvent.setup();
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));

    await guest.receiveWs(wsRec('ev-fail-start', 'rec-fail-1', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-fail-1'));
    await guest.receiveWs(wsRec('ev-fail-end', 'rec-fail-1', 'failed', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'egress_lost',
    }));
    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: false });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    guest.stop();
  });

  it('live_start prompt closes when the host stops the recording', async () => {
    const user = userEvent.setup();
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));

    await guest.receiveWs(wsRec('ev-stop-start', 'rec-stop-1', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-stop-1'));
    // A host stop ends in "processing" with endReason host_stopped; the schema has no "stopped" status.
    await guest.receiveWs(wsRec('ev-stop-end', 'rec-stop-1', 'processing', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    }));
    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: false });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    guest.stop();
  });

  it('live_start prompt closes on the server terminal state even while LiveKit still reports isRecording', async () => {
    const user = userEvent.setup();
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));

    await guest.receiveWs(wsRec('ev-lag-start', 'rec-lag-1', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-lag-1'));
    // LiveKit keeps isRecording true after the server reports the end, until the egress file is written.
    await guest.receiveWs(wsRec('ev-lag-end', 'rec-lag-1', 'processing', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(guest.getLastSession()!.getSnapshot().isRecording).toBe(true);
    // Another evaluation while LiveKit still reports isRecording must not reopen a prompt for the ended recording.
    // A ready frame bumps recordingStateVersion, so the consent effect runs again. Re-emitting the same isRecording
    // would change no effect dependency and re-run nothing.
    await guest.receiveWs(wsRec('ev-lag-ready', 'rec-lag-1', 'ready', '2026-12-14T10:03:30.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    }));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('none');
    expect(guest.getLastSession()!.getSnapshot().isRecording).toBe(true);
    guest.stop();
  });

  it('after a recording ends while LiveKit still reports it, a new recording opens its own live_start prompt', async () => {
    const user = userEvent.setup();
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));

    await guest.receiveWs(wsRec('ev-next-start', 'rec-next-1', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-next-1'));
    await guest.receiveWs(wsRec('ev-next-end', 'rec-next-1', 'processing', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));

    await guest.receiveWs(wsRec('ev-next-2', 'rec-next-2', 'starting', '2026-12-14T10:04:00.000Z', {
      startedAt: '2026-12-14T10:04:00.000Z',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-next-2'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start');
    guest.stop();
  });

  it('live_start prompt moves to a newer live recording, and Stay consents to that recording', async () => {
    const user = userEvent.setup();
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));

    await guest.receiveWs(wsRec('ev-adopt-a', 'rec-adopt-a', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-adopt-a'));
    // rec-adopt-a is still open in LiveKit's view; rec-adopt-b starts before the flag drops.
    await guest.receiveWs(wsRec('ev-adopt-b', 'rec-adopt-b', 'recording', '2026-12-14T10:04:00.000Z', {
      startedAt: '2026-12-14T10:04:00.000Z',
    }));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-adopt-b'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start');

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('none'));
    expect(hasRecordingConsent('rec-adopt-b')).toBe(true);
    expect(hasRecordingConsent('rec-adopt-a')).toBe(false);
    guest.stop();
  });

  it('live_start prompt stays open while its recording is still active, and Leave still leaves', async () => {
    const user = userEvent.setup();
    const guest = createHarness({ meeting: makeMeeting(), currentUserId: USER_ID });
    await guest.openSocket();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('connected'));

    await act(async () => {
      guest.getLastSession()!.emitPatch({ isRecording: true });
    });
    await waitFor(() => expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start'));

    await guest.receiveWs(wsRec('ev-live-start', 'rec-live-1', 'recording', T2));
    await waitFor(() => expect(screen.getByTestId('prompt-id').textContent).toBe('rec-live-1'));
    expect(screen.getByTestId('prompt-reason').textContent).toBe('live_start');

    await user.click(screen.getByRole('button', { name: 'LeaveConsent' }));
    await waitFor(() => expect(screen.getByTestId('phase').textContent).toBe('idle'));
    guest.stop();
  });

  it('keeps every prompt reason other than live_start when the recording is not active', () => {
    const reasons = ['pre_join', 'lobby', 'post_join', 'connect_race', 'reconnect'] as const;
    for (const reason of reasons) {
      const prompt = buildConsentPrompt(null, reason, { willEnableMic: true });
      const { nextPrompt } = evaluateConnectedRecording({
        meeting: makeMeeting(),
        epoch: 1,
        livekitRecording: false,
        livekitToken: null,
        tracker: createLivekitRunTracker(),
        openPrompt: prompt,
        detailFetched: null,
      });
      expect(nextPrompt).toBe(prompt);
    }
  });

  // Reports a WebSocket recording frame for meeting 1 of epoch 1, as the MeetingRosterSync path does.
  const reportFrame = (
    recordingId: string,
    status: MeetingRecordingChangedFrame['status'],
    updatedAt: string,
    end?: { endedAt: string; endReason: MeetingRecordingChangedFrame['endReason'] }
  ): void => {
    recordRecordingChange(1, {
      meetingId: MEETING_ID,
      recordingId,
      sessionNumber: 1,
      status,
      startedBy: HOST_ID,
      startedAt: T2,
      endedAt: end?.endedAt ?? null,
      endReason: end?.endReason ?? null,
      updatedAt,
    });
  };

  it('Stay after the server reported the prompt recording ended consents to nothing', () => {
    const tracker = createLivekitRunTracker();
    advanceLivekitRun(tracker, { isRecording: true });
    reportFrame('rec-stay-1', 'recording', T2);
    reportFrame('rec-stay-1', 'processing', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    });

    const acceptance = resolveConsentAcceptance({
      prompt: buildConsentPrompt('rec-stay-1', 'live_start'),
      meeting: makeMeeting(),
      epoch: 1,
      isRecordingNow: true,
      tracker,
      detailFetched: null,
    });

    expect(acceptance).toEqual({ kind: 'accepted', nextLivekitToken: null });
    expect(hasRecordingConsent('rec-stay-1')).toBe(false);
    expect(tracker.boundByRun.has(tracker.runId)).toBe(false);
  });

  it('Stay after the prompt recording ended binds the LiveKit run to the live recording that is already consented', () => {
    const tracker = createLivekitRunTracker();
    advanceLivekitRun(tracker, { isRecording: true });
    reportFrame('rec-bind-a', 'recording', T2);
    reportFrame('rec-bind-a', 'processing', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    });
    reportFrame('rec-bind-b', 'recording', '2026-12-14T10:04:00.000Z');
    markRecordingConsented('rec-bind-b');

    const acceptance = resolveConsentAcceptance({
      prompt: buildConsentPrompt('rec-bind-a', 'live_start'),
      meeting: makeMeeting(),
      epoch: 1,
      isRecordingNow: true,
      tracker,
      detailFetched: null,
    });

    expect(acceptance).toEqual({ kind: 'accepted', nextLivekitToken: null });
    expect(hasRecordingConsent('rec-bind-a')).toBe(false);
    expect(tracker.boundByRun.get(tracker.runId)).toBe('rec-bind-b');
  });

  it('Stay after the prompt recording ended reprompts for an unconsented live recording', () => {
    const tracker = createLivekitRunTracker();
    advanceLivekitRun(tracker, { isRecording: true });
    reportFrame('rec-reprompt-a', 'recording', T2);
    reportFrame('rec-reprompt-a', 'processing', '2026-12-14T10:03:00.000Z', {
      endedAt: '2026-12-14T10:03:00.000Z',
      endReason: 'host_stopped',
    });
    reportFrame('rec-reprompt-b', 'recording', '2026-12-14T10:04:00.000Z');

    const acceptance = resolveConsentAcceptance({
      prompt: buildConsentPrompt('rec-reprompt-a', 'live_start'),
      meeting: makeMeeting(),
      epoch: 1,
      isRecordingNow: true,
      tracker,
      detailFetched: null,
    });

    expect(acceptance.kind).toBe('reprompt');
    expect(acceptance.kind === 'reprompt' ? acceptance.nextPrompt.recordingId : null).toBe('rec-reprompt-b');
    expect(hasRecordingConsent('rec-reprompt-b')).toBe(false);
  });
});
