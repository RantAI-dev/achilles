import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { Toaster } from 'sonner';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { createDemoRuntime } from '../../../demo';
import { DemoStore } from '../../../demo/store';
import MAYA_FIXTURE from '../../../demo/fixtures/users.json';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { MeetingControlBar } from '../MeetingControlBar';
import type { MeetingSessionState } from '../state/useMeetingSession';
import { AchillesProvider } from '../../../store/AchillesContext';
import { setActiveMeetingId } from '../state/meetingsNav';
import {
  ALEX_ID,
  ALEX_NAME,
  JORDAN_ID,
  JORDAN_NAME,
  dataSourceForUser,
  expectEveryButtonNamed,
  mountMeetingsPage,
  setupMeetingPageEnvironment,
  teardownMeetingPageEnvironment,
} from './meetingPageHarness';

// Calendar-backed meetings whose scheduled time has passed: grace inside 30 days, expired after.
const EVENT_END_MS = Date.parse('2036-02-01T10:00:00.000Z');
const EXPIRES_MS = EVENT_END_MS + 30 * 86_400_000;
const MAYA_ID = MAYA_FIXTURE.find((u) => u.email === 'maya@rantai.test')!.id;

beforeEach(setupMeetingPageEnvironment);
afterEach(teardownMeetingPageEnvironment);

async function arrange(store: DemoStore, demo: ReturnType<typeof createDemoRuntime>, title: string) {
  demo.fetch.setActingUser(ALEX_ID);
  const eventRes = await demo.fetch('/v1/calendar/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      attendeeIds: [JORDAN_ID, MAYA_ID],
      isAllDay: false,
      startLocal: '2036-02-01T09:00:00',
      timeZone: 'UTC',
      durationMinutes: 60,
    }),
  });
  expect(eventRes.status).toBe(201);
  const event = (await eventRes.json()) as { id: string };
  demo.fetch.setActingUser(ALEX_ID);
  const confRes = await demo.fetch(`/v1/calendar/events/${event.id}/conference`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  expect(confRes.status).toBe(200);
  const { conference } = (await confRes.json()) as { conference: { meetingId: string } };
  setActiveMeetingId(conference.meetingId);
  return { eventId: event.id, meetingId: conference.meetingId };
}

function headerPill(): HTMLElement {
  const header = document.querySelector('header');
  if (!header) throw new Error('no header rendered');
  return header as HTMLElement;
}

function bar(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-controls]');
  if (!element) throw new Error('the control bar is not rendered');
  return element;
}

describe('a meeting in its grace period', () => {
  it('shows Past, the open-until line, and the normal pre-join page', async () => {
    const store = new DemoStore();
    let nowMs = EVENT_END_MS + 3_600_000;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    await arrange(store, demo, 'Grace workshop');
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Grace workshop' })).toBeTruthy();

    expect(within(headerPill()).getByText('Past')).toBeTruthy();
    const notice = screen.getByText(/^Scheduled time passed\. Open until .+$/);
    expect(notice.textContent).not.toContain('2036');
    expect(notice.getAttribute('role')).toBeNull();

    // The page before the event: preview, Join, devices and the host menu all stay.
    expect(screen.getAllByText(JORDAN_NAME).length).toBeGreaterThan(0);
    expect(within(bar()).getByRole('button', { name: 'Join meeting' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Turn off camera' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Host controls' })).toBeTruthy();
    expectEveryButtonNamed(bar());
    void nowMs;
  });
});

describe('an expired meeting', () => {
  it('shows Expired with no Join, devices or host menu, and keeps panels readable (host)', async () => {
    const store = new DemoStore();
    store.meetings.nowMs = () => EXPIRES_MS + 1_000;
    const demo = createDemoRuntime(store);
    const { meetingId } = await arrange(store, demo, 'Expired workshop');
    const meeting = store.meetings.meetings.get(meetingId)!;
    meeting.participants.find((p) => p.userId === JORDAN_ID)!.admissionState = 'waiting';
    mountMeetingsPage(demo, ALEX_ID);
    expect(await screen.findByRole('heading', { name: 'Expired workshop' })).toBeTruthy();

    expect(within(headerPill()).getByText('Expired')).toBeTruthy();
    expect(screen.getAllByText('Expired').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('heading', { name: 'This meeting link has expired' })).toBeTruthy();
    expect(screen.getByText('Links close 30 days after the event ends.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back to room details' })).toBeNull();

    expect(within(bar()).queryByRole('button', { name: 'Join meeting' })).toBeNull();
    expect(within(bar()).queryByRole('button', { name: /microphone/ })).toBeNull();
    expect(within(bar()).queryByRole('button', { name: /camera/ })).toBeNull();
    expect(within(bar()).queryByRole('button', { name: 'Host controls' })).toBeNull();
    expect(within(bar()).getByRole('button', { name: 'Participants' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Chat' })).toBeTruthy();
    expectEveryButtonNamed(bar());

    // Participants panel: readable, and none of the host management actions.
    expect(screen.getAllByText(new RegExp(`^${ALEX_NAME}`)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(new RegExp(`^${JORDAN_NAME}`)).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /add people/i })).toBeNull();
    expect(screen.queryByText('Add people from the calendar event')).toBeNull();
    expect(screen.queryByRole('button', { name: new RegExp(`Admit ${JORDAN_NAME}`) })).toBeNull();
    expect(screen.queryByRole('button', { name: new RegExp(`Deny ${JORDAN_NAME}`) })).toBeNull();
    expect(screen.queryByRole('button', { name: new RegExp(`Mute ${JORDAN_NAME}`) })).toBeNull();
    expect(screen.queryByRole('button', { name: new RegExp(`Remove ${JORDAN_NAME}`) })).toBeNull();

    // Chat panel: the expired notice, messages readable, no composer.
    const { default: userEvent } = await import('@testing-library/user-event');
    const user = userEvent.setup();
    await user.click(within(bar()).getByRole('button', { name: 'Chat' }));
    expect(await screen.findByText('This meeting link has expired. You can still read the chat.')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
  });

  it('an attendee also sees the expired view and a readable roster with no management actions', async () => {
    const store = new DemoStore();
    store.meetings.nowMs = () => EXPIRES_MS + 1_000;
    const demo = createDemoRuntime(store);
    await arrange(store, demo, 'Expired for guests');
    mountMeetingsPage(demo, JORDAN_ID);
    expect(await screen.findByRole('heading', { name: 'Expired for guests' })).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'This meeting link has expired' })).toBeTruthy();
    expect(within(bar()).queryByRole('button', { name: 'Join meeting' })).toBeNull();
    expect(screen.getByText(new RegExp(`^${ALEX_NAME}`))).toBeTruthy();
    expect(screen.queryByRole('button', { name: /add people/i })).toBeNull();
  });
});

describe('a live meeting past the limit', () => {
  it('still reads Live and offers Join to everyone else', async () => {
    const store = new DemoStore();
    let nowMs = EVENT_END_MS + 3_600_000;
    store.meetings.nowMs = () => nowMs;
    const demo = createDemoRuntime(store);
    const { meetingId } = await arrange(store, demo, 'Still running');
    demo.fetch.setActingUser(ALEX_ID);
    const joinRes = await demo.fetch(`/v1/meetings/${meetingId}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(joinRes.status).toBe(200);

    nowMs = EXPIRES_MS + 60_000;
    mountMeetingsPage(demo, JORDAN_ID);
    expect(await screen.findByRole('heading', { name: 'Still running' })).toBeTruthy();
    expect(within(headerPill()).getByText('Live')).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Join meeting' })).toBeTruthy();
    expect(within(bar()).getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
  });
});

describe('a connected person past the limit', () => {
  it('keeps Leave, microphone and camera whatever the cached state says', async () => {
    const snapshot: MediaSessionSnapshot = {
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
    const session = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      attach: () => () => {},
      leave: () => Promise.resolve(),
      setMicrophone: () => Promise.resolve(),
      setCamera: () => Promise.resolve(),
      setScreenShare: () => Promise.resolve(),
      setHandRaised: () => Promise.resolve(),
      sendReaction: () => Promise.resolve(),
    } as unknown as MediaSession;
    const meeting = {
      id: 'mtg-connected-expired',
      kind: 'scheduled',
      status: 'idle',
      scheduleState: 'expired',
      expiresAt: '2036-03-02T10:00:00.000Z',
      title: 'Connected past limit',
      hostId: ALEX_ID,
      participants: [{ admissionState: 'admitted', userId: ALEX_ID }],
    } as unknown as MeetingDetail;
    const sessionState: MeetingSessionState = {
      phase: 'connected',
      session,
      snapshot,
      errorMessage: null,
      joinRefused: false,
      join: () => Promise.resolve(),
      leave: () => Promise.resolve(),
      resetPhase: () => {},
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <AchillesProvider dataSource={dataSourceForUser(ALEX_ID)}>
            <Toaster />
            <MeetingControlBar meeting={meeting} sessionState={sessionState} isHost />
          </AchillesProvider>
        </TooltipProvider>
      </QueryClientProvider>
    );

    expect(screen.getByRole('button', { name: 'Leave meeting' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off microphone' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off camera' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join meeting' })).toBeNull();
  });
});
