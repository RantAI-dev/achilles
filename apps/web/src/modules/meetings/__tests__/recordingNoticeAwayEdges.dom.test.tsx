import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createFakeBrowserWs, tick } from '../../../api/__tests__/fakeSocket';
import { AccessProvider } from '../../../api/AccessProvider';
import { ApiError } from '../../../api/errors';
import type { Transport, TransportRequest } from '../../../api/http';
import type { MediaSessionAdapter } from '../../../api/media/mediaSession';
import { RuntimeProvider, useRuntimeActions, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingLayer } from '../MeetingLayer';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { MeetingRosterSync } from '../state/MeetingRosterSync';
import { setActiveMeetingId } from '../state/meetingsNav';
import { useMeetingSession, type RecordingConsentPrompt } from '../state/useMeetingSession';
import {
  ALEX_ID,
  ASYNC_FIND_TIMEOUT,
  dataSourceForUser,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';
import { FakeMediaSession, MEETING_ID, OTHER_ID, T2, makeActiveRec, makeMeeting, wsRec } from './recordingConsentHarness';

const POLL_WAIT = { timeout: 8000, interval: 50 };

function promptFor(recordingId: string | null): RecordingConsentPrompt {
  return {
    recordingId,
    reason: 'live_start',
    leftOutUntilStay: true,
    willEnableMic: false,
    willEnableCamera: false,
    screenShareStopped: false,
  };
}

beforeEach(() => {
  setupMeetingPageEnvironment();
  setActiveMeetingId(null);
});

afterEach(async () => {
  await teardownMeetingPageEnvironment();
});

describe('RecordingConsentDialog button identity across recording changes', () => {
  it('remounts Stay/Leave on recording change so a press started on A does not answer B, while preserving focus', () => {
    const onStay = mock(() => {});
    const onLeave = mock(() => {});
    const { rerender } = render(
      <RecordingConsentDialog prompt={promptFor('rec-A')} onStay={onStay} onLeave={onLeave} />
    );

    const stayA = screen.getByRole('button', { name: 'Stay' });
    stayA.focus();
    expect(document.activeElement).toBe(stayA);
    fireEvent.pointerDown(stayA);

    // Recording B replaces A before pointer release.
    rerender(<RecordingConsentDialog prompt={promptFor('rec-B')} onStay={onStay} onLeave={onLeave} />);

    const stayB = screen.getByRole('button', { name: 'Stay' });
    expect(stayB).not.toBe(stayA);
    expect(document.activeElement).toBe(stayB);

    // Releasing on the unmounted button A does not answer B.
    fireEvent.pointerUp(stayA);
    expect(onStay).not.toHaveBeenCalled();

    // Unnamed notice gaining a name remounts the buttons too.
    rerender(<RecordingConsentDialog prompt={promptFor(null)} onStay={onStay} onLeave={onLeave} />);
    const stayUnnamed = screen.getByRole('button', { name: 'Stay' });
    stayUnnamed.focus();
    rerender(<RecordingConsentDialog prompt={promptFor('rec-named')} onStay={onStay} onLeave={onLeave} />);
    const stayNamed = screen.getByRole('button', { name: 'Stay' });
    expect(stayNamed).not.toBe(stayUnnamed);
    expect(document.activeElement).toBe(stayNamed);
  });

  it('ignores Space held down across a recording change and accepts the next single click on B', async () => {
    const user = userEvent.setup();
    const onStay = mock(() => {});
    const onLeave = mock(() => {});
    const { rerender } = render(
      <RecordingConsentDialog prompt={promptFor('rec-A')} onStay={onStay} onLeave={onLeave} />
    );

    const stayA = screen.getByRole('button', { name: 'Stay' });
    stayA.focus();
    await user.keyboard('{ >}');

    rerender(<RecordingConsentDialog prompt={promptFor('rec-B')} onStay={onStay} onLeave={onLeave} />);

    const stayB = screen.getByRole('button', { name: 'Stay' });
    expect(stayB).not.toBe(stayA);
    expect(document.activeElement).toBe(stayB);

    await user.keyboard('{/ }');
    expect(onStay).not.toHaveBeenCalled();

    // One real click on B must not be swallowed.
    await user.click(stayB);
    expect(onStay).toHaveBeenCalledTimes(1);
  });

  it('ignores repeated Enter held down across a recording change and accepts the next single click on B', async () => {
    const user = userEvent.setup();
    const onStay = mock(() => {});
    const onLeave = mock(() => {});
    const { rerender } = render(
      <RecordingConsentDialog prompt={promptFor('rec-A')} onStay={onStay} onLeave={onLeave} />
    );

    const stayA = screen.getByRole('button', { name: 'Stay' });
    stayA.focus();
    rerender(<RecordingConsentDialog prompt={promptFor('rec-B')} onStay={onStay} onLeave={onLeave} />);

    const stayB = screen.getByRole('button', { name: 'Stay' });
    expect(stayB).not.toBe(stayA);
    expect(document.activeElement).toBe(stayB);

    // Repeat Enter while held down over the change is prevented.
    const repeatEv = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    stayB.dispatchEvent(repeatEv);
    expect(repeatEv.defaultPrevented).toBe(true);
    expect(onStay).not.toHaveBeenCalled();

    // One real click on B answers B once.
    await user.click(stayB);
    expect(onStay).toHaveBeenCalledTimes(1);
  });
});

describe('slow declineConsent does not close a newly joined meeting', () => {
  it('closes A and keeps B connected when A devices finish stopping after switching to B', async () => {
    let releaseSlowMic: (() => void) | null = null;
    const sessions: FakeMediaSession[] = [];
    const meetingA = makeMeeting({ id: MEETING_ID, title: 'Meeting A' });
    const meetingB = makeMeeting({ id: OTHER_ID, title: 'Meeting B' });
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        if (req.method === 'POST' && req.path.endsWith('/join')) {
          const id = req.path.includes(OTHER_ID) ? OTHER_ID : MEETING_ID;
          return { serverUrl: 'wss://lk.local', token: `tok-${id}`, identity: 'u1', activeRecording: null } as T;
        }
        return {} as T;
      },
    };
    const adapter: MediaSessionAdapter = {
      async connect(opts) {
        const s = new FakeMediaSession(opts, false, `PA_${opts.meetingId}`);
        if (opts.meetingId === MEETING_ID) {
          const origSetMic = s.setMicrophone.bind(s);
          s.setMicrophone = async (enabled: boolean) => {
            if (!enabled) {
              await new Promise<void>((resolve) => {
                releaseSlowMic = resolve;
              });
            }
            return origSetMic(enabled);
          };
        }
        sessions.push(s);
        return s;
      },
    };
    const fakeWs = createFakeBrowserWs();
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
      mediaAdapter: () => adapter,
    };

    let latest: ReturnType<typeof useMeetingSession> | null = null;
    function Harness({ meeting }: { meeting: ReturnType<typeof makeMeeting> }) {
      latest = useMeetingSession(meeting, 'user-1');
      return <div data-phase={latest.phase} />;
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <Harness meeting={meetingA} />
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    try {
      await act(async () => {
        await latest!.join({ micOn: true, cameraOn: false });
      });
      expect(latest!.phase).toBe('connected');
      const sessionA = sessions[0];

      // Trigger a live recording notice on A.
      const recordingA = makeMeeting({
        id: MEETING_ID,
        title: 'Meeting A',
        activeRecording: { ...makeActiveRec('rec-slow-1'), isOptIn: true },
      });
      view.rerender(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={API_ONLY} capabilities={['meetings']}>
              <Harness meeting={recordingA} />
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );
      await waitFor(() => expect(latest!.consentPrompt).not.toBeNull(), POLL_WAIT);

      // Start declining A (pauses on slow mic disable), then switch to B and join B.
      let declinePromise: Promise<void>;
      act(() => {
        declinePromise = latest!.declineConsent();
      });
      await waitFor(() => expect(releaseSlowMic).not.toBeNull(), POLL_WAIT);

      view.rerender(
        <QueryClientProvider client={qc}>
          <RuntimeProvider runtime={runtime}>
            <AccessProvider config={API_ONLY} capabilities={['meetings']}>
              <Harness meeting={meetingB} />
            </AccessProvider>
          </RuntimeProvider>
        </QueryClientProvider>
      );
      await act(async () => {
        await latest!.join({ micOn: true, cameraOn: false });
      });
      expect(latest!.phase).toBe('connected');
      const sessionB = sessions[1];

      // Release A's slow device stop: B must stay connected and A must be closed.
      await act(async () => {
        releaseSlowMic!();
        await declinePromise!;
      });
      expect(latest!.phase).toBe('connected');
      expect(sessionB.leaveCalls).toBe(0);
      expect(sessionA.leaveCalls).toBeGreaterThan(0);
    } finally {
      view.unmount();
      fakeWs.ws.disconnect();
    }
  }, 20000);
});

describe('away recording with all devices on, and sign-out while away', () => {
  function mountAwayHarness() {
    const fakeWs = createFakeBrowserWs();
    const socketPromise = fakeWs.connectAndOpen();
    const sessions: FakeMediaSession[] = [];
    const consentCalls: { decision: string }[] = [];
    let currentMeeting = makeMeeting({
      participants: [
        { userId: 'host-1', role: 'host', admissionState: 'admitted', isConnected: true, participantId: 'p-host' },
        { userId: ALEX_ID, role: 'participant', admissionState: 'admitted', isConnected: false, participantId: 'p-alex' },
      ],
    });
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        const path = req.path.split('?')[0];
        if (req.method === 'GET' && path === '/v1/meetings') return { data: [currentMeeting], nextCursor: null } as T;
        if (req.method === 'GET' && path === `/v1/meetings/${MEETING_ID}`) return { ...currentMeeting } as T;
        if (req.method === 'POST' && path === `/v1/meetings/${MEETING_ID}/join`) {
          return { serverUrl: 'wss://lk.local', token: 'tok', identity: 'u1', activeRecording: currentMeeting.activeRecording ?? null } as T;
        }
        if (req.method === 'PUT' && req.path.endsWith('/consent')) {
          const body = req.body as { decision: string; connectionId: string; revision: number };
          consentCalls.push(body);
          return { connectionId: body.connectionId, decision: body.decision, revision: body.revision, decidedAt: T2 } as T;
        }
        if (path.startsWith(`/v1/meetings/${MEETING_ID}/recordings`) || path.startsWith(`/v1/meetings/${MEETING_ID}/messages`)) {
          return { data: [], nextCursor: null } as T;
        }
        throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
      },
    };
    const adapter: MediaSessionAdapter = {
      async connect(opts) {
        const s = new FakeMediaSession(opts, false, 'PA_all');
        sessions.push(s);
        return s;
      },
    };
    const runtime: RuntimeHandle = {
      ws: fakeWs.ws,
      router: { auth: transport, forFeature: () => transport, external: () => async () => new Response() },
      setActingUser: () => {},
      resetDemo: () => {},
      mediaAdapter: () => adapter,
    };

    function Shell() {
      const { activeModule, setActiveModule } = useAchilles();
      const { resetDemo } = useRuntimeActions();
      const [slot, setSlot] = useState<HTMLDivElement | null>(null);
      const active = activeModule === 'meetings';
      return (
        <div>
          <button type="button" onClick={() => setActiveModule('home')}>Go home</button>
          <button type="button" onClick={() => setActiveModule('meetings')}>Go meetings</button>
          <button type="button" onClick={() => resetDemo()}>Sign out</button>
          {active && <div ref={setSlot} />}
          <MeetingLayer slot={slot} active={active} allowed phoneDetailOpen={false} />
        </div>
      );
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setActiveMeetingId(MEETING_ID);
    const view = render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <TooltipProvider>
              <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
                <MeetingRosterSync />
                <Shell />
              </AchillesProvider>
            </TooltipProvider>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );
    return {
      view,
      sessions,
      consentCalls,
      async startOptInRecording(id: string) {
        currentMeeting = { ...currentMeeting, activeRecording: { ...makeActiveRec(id), isConsentEnforced: true, isOptIn: true } };
        await socketPromise;
        await act(async () => {
          fakeWs.socket().receive(wsRec(`evt-${id}`, id, 'recording', T2, { isConsentEnforced: true, isOptIn: true }));
          await tick();
        });
      },
      stop: () => {
        view.unmount();
        fakeWs.ws.disconnect();
      },
    };
  }

  it('keeps mic, camera, and screen share on when a recording starts away, sending Stay exactly once', async () => {
    const user = userEvent.setup();
    const h = mountAwayHarness();
    try {
      await user.click(await screen.findByRole('button', { name: 'Go meetings' }, ASYNC_FIND_TIMEOUT));
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);

      // Turn on mic, camera, and screen share before leaving the module.
      const s = h.sessions[0];
      await act(async () => {
        await s.setMicrophone(true);
        await s.setCamera(true);
        await s.setScreenShare(true);
      });
      await user.click(screen.getByRole('button', { name: 'Go home' }));
      await screen.findByRole('region', { name: 'Meeting window' }, ASYNC_FIND_TIMEOUT);

      await h.startOptInRecording('rec-all-on');
      const dialog = await screen.findByRole('alertdialog', undefined, ASYNC_FIND_TIMEOUT);
      const local = s.getSnapshot().participants.find((p) => p.isLocal);
      expect(local?.micOn).toBe(true);
      expect(local?.cameraOn).toBe(true);
      expect(local?.screenSharing).toBe(true);
      expect(h.consentCalls).toHaveLength(0);

      await user.click(within(dialog).getByRole('button', { name: 'Stay' }));
      await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')), POLL_WAIT);
      expect(h.consentCalls).toHaveLength(1);
      expect(h.consentCalls[0].decision).toBe('stay');
    } finally {
      h.stop();
    }
  }, 25000);

  it('closes the connection when signing out while away', async () => {
    const user = userEvent.setup();
    const h = mountAwayHarness();
    try {
      await user.click(await screen.findByRole('button', { name: 'Go meetings' }, ASYNC_FIND_TIMEOUT));
      await user.click(await screen.findByRole('button', { name: 'Join meeting' }, ASYNC_FIND_TIMEOUT));
      await screen.findByRole('button', { name: 'Leave meeting' }, ASYNC_FIND_TIMEOUT);

      await user.click(screen.getByRole('button', { name: 'Go home' }));
      await screen.findByRole('region', { name: 'Meeting window' }, ASYNC_FIND_TIMEOUT);
      const s = h.sessions[0];

      // Sign-out bumps sessionEpoch.
      await user.click(screen.getByRole('button', { name: 'Sign out' }));
      await waitFor(() => expect(s.leaveCalls).toBeGreaterThan(0), POLL_WAIT);
      expectAbsent(screen.queryByRole('region', { name: 'Meeting window' }));
    } finally {
      h.stop();
    }
  }, 25000);
});
