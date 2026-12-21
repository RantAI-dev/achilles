import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useState } from 'react';
import { API_ONLY } from '../../../auth/__tests__/fakeServer';
import { AccessProvider } from '../../../api/AccessProvider';
import type { MeetingRecordingResponse } from '../../../api/clients/meetingRecordings';
import { ApiError } from '../../../api/errors';
import type { FetchLike, Transport, TransportRequest } from '../../../api/http';
import { createDemoRuntime } from '../../../demo';
import { RuntimeProvider, type RuntimeHandle } from '../../../api/RuntimeProvider';
import { PortalContainerContext } from '../../../components/ui/portalContainer';
import { expectAbsent } from '../../../test/expectAbsent';
import { MeetingRecordingsPanel } from '../MeetingRecordingsPanel';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { setActiveMeetingId } from '../state/meetingsNav';
import type { RecordingConsentPrompt } from '../state/useMeetingSession';
import {
  ALEX_ID,
  JORDAN_ID,
  createMeetingViaApi,
  expectEveryButtonNamed,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  stubMatchMedia,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

const MEETING_ID = 'meeting-1';

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

/** The fullscreen stage box: dialogs portalled from inside must land in this element. */
function StageBox({ children }: { children: React.ReactNode }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  return (
    <div data-stage-box="" ref={setBox}>
      <PortalContainerContext.Provider value={box}>{children}</PortalContainerContext.Provider>
    </div>
  );
}

function stageBox(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-stage-box]');
  if (!el) throw new Error('no stage box');
  return el;
}

function makePrompt(overrides: Partial<RecordingConsentPrompt> = {}): RecordingConsentPrompt {
  return {
    recordingId: 'rec-1',
    reason: 'live_start',
    willEnableMic: false,
    willEnableCamera: false,
    screenShareStopped: false,
    ...overrides,
  };
}

function renderConsent(prompt: RecordingConsentPrompt | null, calls: { stay: number; leave: number }) {
  const ui = (current: RecordingConsentPrompt | null) => (
    <StageBox>
      <RecordingConsentDialog
        prompt={current}
        onStay={async () => {
          calls.stay += 1;
        }}
        onLeave={async () => {
          calls.leave += 1;
        }}
      />
    </StageBox>
  );
  const view = render(ui(prompt));
  return { view, rerenderConsent: (next: RecordingConsentPrompt | null) => view.rerender(ui(next)) };
}

describe('recording consent dialog accessibility', () => {
  it('renders inside the fullscreen container, ignores Escape, starts focus on Stay, and Stay works from the keyboard', async () => {
    const user = userEvent.setup();
    const calls = { stay: 0, leave: 0 };
    renderConsent(makePrompt(), calls);

    const dialog = await screen.findByRole('alertdialog');
    expect(stageBox().contains(dialog)).toBe(true);
    expect(screen.getByText('This meeting is being recorded')).toBeTruthy();
    expect(screen.getByText('By staying in this meeting, you agree to be recorded.')).toBeTruthy();
    expectEveryButtonNamed(dialog);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stay' }));

    await user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(calls).toEqual({ stay: 0, leave: 0 });

    await user.keyboard('{Enter}');
    await waitFor(() => expect(calls.stay).toBe(1));
    expect(calls.leave).toBe(0);
  }, 15000);

  it('keeps Tab focus inside the dialog and Leave works from the keyboard', async () => {
    const user = userEvent.setup();
    const calls = { stay: 0, leave: 0 };
    renderConsent(makePrompt(), calls);

    const dialog = await screen.findByRole('alertdialog');
    const stay = screen.getByRole('button', { name: 'Stay' });
    const leave = screen.getByRole('button', { name: 'Leave' });
    expect(document.activeElement).toBe(stay);

    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(leave);

    await user.keyboard('{Enter}');
    await waitFor(() => expect(calls.leave).toBe(1));
    expect(calls.stay).toBe(0);
  }, 15000);

  it('states the device and screen-share consequences on reconnect, and closes when the prompt clears', async () => {
    const user = userEvent.setup();
    const calls = { stay: 0, leave: 0 };
    const { rerenderConsent } = renderConsent(
      makePrompt({
        reason: 'reconnect',
        willEnableMic: true,
        willEnableCamera: true,
        screenShareStopped: true,
      }),
      calls
    );

    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    expect(
      screen.getByText('Choosing Stay will turn on your microphone and camera according to your settings.')
    ).toBeTruthy();
    expect(
      screen.getByText('Your screen share was stopped and will need to be started again.')
    ).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Stay' }));
    expect(calls.stay).toBe(1);

    rerenderConsent(null);
    // This DOM has no CSS animation engine, so the animationend a browser fires is sent by hand.
    const closing = screen.queryByRole('alertdialog');
    if (closing) {
      fireEvent.animationEnd(closing);
      fireEvent.transitionEnd(closing);
    }
    await waitFor(() => expectAbsent(screen.queryByRole('alertdialog')));
  }, 15000);

  it('names only the microphone when only the microphone will turn back on', async () => {
    renderConsent(makePrompt({ reason: 'connect_race', willEnableMic: true }), { stay: 0, leave: 0 });
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    expect(
      screen.getByText('Choosing Stay will turn on your microphone according to your settings.')
    ).toBeTruthy();
    expectAbsent(screen.queryByText(/camera according/));
    expectAbsent(screen.queryByText(/screen share was stopped/));
  }, 15000);
});

function makeReadyRecording(): MeetingRecordingResponse {
  return {
    id: 'rec-a11y',
    meetingId: MEETING_ID,
    sessionNumber: 1,
    status: 'ready',
    startedBy: ALEX_ID,
    startedAt: '2026-12-14T14:00:00.000Z',
    endedAt: '2026-12-14T14:42:04.000Z',
    endReason: 'host_stopped',
    durationSeconds: 2524,
    sizeBytes: 398_458_880,
    contentType: 'video/mp4',
    createdAt: '2026-12-14T15:00:00.000Z',
    updatedAt: '2026-12-14T15:00:00.000Z',
  };
}

function createPlayerRuntime(recording: MeetingRecordingResponse): RuntimeHandle {
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      if (req.method === 'GET' && req.path.startsWith(`/v1/meetings/${MEETING_ID}/recordings`) && !req.path.includes('/download')) {
        return { data: [recording], nextCursor: null } as T;
      }
      if (req.method === 'GET' && req.path.includes(`/recordings/${recording.id}/download`)) {
        return {
          recording,
          download: {
            method: 'GET',
            url: 'https://s3.example.com/rec-a11y-1.mp4',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          },
        } as T;
      }
      throw new ApiError({ status: 404, code: 'not_found', message: `Unhandled ${req.method} ${req.path}` });
    },
  };
  const externalFetch: FetchLike = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  return {
    router: {
      auth: transport,
      forFeature: () => transport,
      external: () => externalFetch,
    },
    setActingUser: () => {},
    resetDemo: () => {},
  };
}

describe('recording player dialog accessibility', () => {
  it('renders inside the fullscreen container, closes on Escape, and returns focus to the Play button', async () => {
    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={createPlayerRuntime(makeReadyRecording())}>
          <AccessProvider config={API_ONLY} capabilities={['meetings']}>
            <StageBox>
              <MeetingRecordingsPanel meetingId={MEETING_ID} isHost viewerZone="UTC" showToast={() => {}} />
            </StageBox>
          </AccessProvider>
        </RuntimeProvider>
      </QueryClientProvider>
    );

    const play = await screen.findByRole('button', { name: 'Play' });
    expectEveryButtonNamed(stageBox());
    await user.click(play);

    const dialog = await screen.findByRole('dialog');
    expect(stageBox().contains(dialog)).toBe(true);
    expectEveryButtonNamed(dialog);
    await waitFor(() => {
      const video = document.querySelector('video');
      expect(video?.getAttribute('src')).toContain('rec-a11y-1.mp4');
    });

    await user.keyboard('{Escape}');
    await waitFor(() => expectAbsent(screen.queryByRole('dialog')));
    expect(document.activeElement).toBe(play);
  }, 20000);
});

describe('desktop panel Escape and the consent dialog', () => {
  it('Escape does not close the open desktop panel while the consent dialog is open', async () => {
    const restore = stubMatchMedia({ '(min-width: 1024px)': true });
    try {
      const user = userEvent.setup();
      const demo = createDemoRuntime();
      const created = await createMeetingViaApi(demo, ALEX_ID, {
        title: 'Consent Escape',
        kind: 'instant',
        participantIds: [JORDAN_ID],
      });
      setActiveMeetingId(created.id);
      mountMeetingsPage(demo, ALEX_ID);
      expect(await screen.findByRole('heading', { name: 'Consent Escape' })).toBeTruthy();
      // The side panel is open by default at desktop width.
      expect(await screen.findByRole('button', { name: 'Close participants' })).toBeTruthy();
      // The consent dialog renders in its own root below, which rebinds `screen` to that root;
      // page queries go through the body-rooted handle captured here.
      const page = within(document.body);

      const consent = renderConsent(makePrompt(), { stay: 0, leave: 0 });
      expect(await screen.findByRole('alertdialog')).toBeTruthy();

      await user.keyboard('{Escape}');
      // While the modal consent dialog is open the page behind it is inert and hidden from the
      // accessibility tree, so the still-open panel is checked in the DOM.
      expect(document.querySelector('[aria-label="Close participants"]')).toBeTruthy();
      expect(page.getByRole('alertdialog')).toBeTruthy();

      consent.view.unmount();
      await waitFor(() => expectAbsent(page.queryByRole('alertdialog')));

      await user.keyboard('{Escape}');
      await waitFor(() =>
        expectAbsent(document.querySelector('[aria-label="Close participants"]'))
      );
    } finally {
      restore();
    }
  }, 20000);
});
