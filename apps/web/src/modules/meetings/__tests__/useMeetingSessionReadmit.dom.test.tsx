// A person the host turned away or removed keeps this page open. When the host lets them in
// again, the page must offer Join on its own: no reload, and no connection until they ask.
import { afterEach, describe, expect, it } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import { createAppRuntime } from '../../../api/runtime';
import { createDemoRuntime } from '../../../demo';
import usersFixture from '../../../demo/fixtures/users.json';
import { detailPollConfig, detailPollMs } from '../state/detailPoll';
import { useMeetingSession } from '../state/useMeetingSession';

const ALEX_ID = usersFixture[0].id;
const JORDAN_ID = usersFixture[1].id;

function Probe({ meeting }: { meeting: MeetingDetail }) {
  const state = useMeetingSession(meeting, JORDAN_ID);
  return (
    <div>
      <span data-testid="phase">{state.phase}</span>
      <button type="button" onClick={() => void state.join()}>
        Join now
      </button>
      <button type="button" onClick={state.resetPhase}>
        Back
      </button>
    </div>
  );
}

async function postAs(
  demo: ReturnType<typeof createDemoRuntime>,
  userId: string,
  path: string
): Promise<Response> {
  demo.fetch.setActingUser(userId);
  return demo.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
}

async function hostActionAndDetail(
  demo: ReturnType<typeof createDemoRuntime>,
  runtime: ReturnType<typeof createAppRuntime>,
  meetingId: string,
  action: 'deny' | 'admit' | 'kick'
): Promise<MeetingDetail> {
  const res = await postAs(
    demo,
    ALEX_ID,
    `/v1/meetings/${meetingId}/participants/${JORDAN_ID}/${action}`
  );
  expect(res.status).toBe(200);
  demo.fetch.setActingUser(JORDAN_ID);
  return getMeeting(runtime.router.forFeature('meetings'), meetingId);
}

class FakeSession {
  private snapshot: MediaSessionSnapshot;
  private listeners = new Set<() => void>();
  constructor(userId: string) {
    this.snapshot = {
      connection: 'connected',
      participants: [
        {
          identity: 'p-1',
          userId,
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
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  setMicrophone = async () => {};
  setCamera = async () => {};
  setScreenShare = async () => {};
  setHandRaised = async () => {};
  sendReaction = async () => {};
  attach = () => () => {};
  leave = async () => {};
  asSession(): MediaSession {
    return this as unknown as MediaSession;
  }
}

interface Harness {
  runtime: ReturnType<typeof createAppRuntime>;
  meetingId: string;
  rerenderWith: (meeting: MeetingDetail) => void;
  connectCalls: () => number;
  session: () => FakeSession | null;
}

async function mountJordan(
  demo: ReturnType<typeof createDemoRuntime>,
  body: Record<string, unknown>,
  hostJoinsFirst = false
): Promise<Harness> {
  demo.fetch.setActingUser(ALEX_ID);
  const createdRes = await demo.fetch('/v1/meetings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const created = (await createdRes.json()) as { id: string };

  const runtime = createAppRuntime(
    { mode: 'demo', hybrid: false, apiBaseUrl: '', wsBaseUrl: '' },
    demo
  );
  let connectCalls = 0;
  let current: FakeSession | null = null;
  runtime.mediaAdapter = () => ({
    connect: async () => {
      connectCalls += 1;
      current = new FakeSession(JORDAN_ID);
      return current.asSession();
    },
  });

  if (hostJoinsFirst) {
    // A live lobby meeting: the host's join starts it, so Jordan's pending row stays pending
    // in the prop the hook sees (the real page refreshes it by polling).
    const joinRes = await postAs(demo, ALEX_ID, `/v1/meetings/${created.id}/join`);
    expect(joinRes.status).toBe(200);
  }
  demo.fetch.setActingUser(JORDAN_ID);
  const initial = await getMeeting(runtime.router.forFeature('meetings'), created.id);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (meeting: MeetingDetail) => (
    <QueryClientProvider client={qc}>
      <RuntimeProvider runtime={runtime}>
        <Probe meeting={meeting} />
      </RuntimeProvider>
    </QueryClientProvider>
  );
  const view = render(tree(initial));
  return {
    runtime,
    meetingId: created.id,
    rerenderWith: (meeting) => view.rerender(tree(meeting)),
    connectCalls: () => connectCalls,
    session: () => current,
  };
}

function phaseIs(expected: string) {
  return () => expect(screen.getByTestId('phase').textContent).toBe(expected);
}

/** Drives the snapshot change a real session reports on a kick. */
function endAsRemoved(session: FakeSession | null): void {
  expect(session).not.toBeNull();
  const inner = session as unknown as {
    snapshot: MediaSessionSnapshot;
    listeners: Set<() => void>;
  };
  inner.snapshot = { ...inner.snapshot, connection: 'disconnected', disconnectReason: 'removed' };
  for (const listener of [...inner.listeners]) listener();
}

afterEach(cleanup);

describe('useMeetingSession letting a turned-away person back in', () => {
  it('declined in the lobby offers Join again once admitted, without connecting', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const h = await mountJordan(
      demo,
      {
        title: 'Lobby readmit',
        kind: 'instant',
        participantIds: [JORDAN_ID],
        isLobbyEnabled: true,
      },
      true
    );
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('waiting'));

    const denied = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'deny');
    h.rerenderWith(denied);
    await waitFor(phaseIs('declined'));

    const admitted = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'admit');
    h.rerenderWith(admitted);
    await waitFor(phaseIs('idle'));
    expect(h.connectCalls()).toBe(0);
  }, 15000);

  it('not admitted on a fresh join offers Join again once let in, without connecting', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const h = await mountJordan(demo, {
      title: 'Fresh readmit',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: true,
    });
    // Host denies Jordan before he ever joins; his Join then lands on not-admitted.
    const denied = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'deny');
    h.rerenderWith(denied);
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('not_admitted'));

    const admitted = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'admit');
    h.rerenderWith(admitted);
    await waitFor(phaseIs('idle'));
    expect(h.connectCalls()).toBe(0);
  }, 15000);

  it('removed offers Join again once let in, without reconnecting', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const h = await mountJordan(demo, {
      title: 'Removed readmit',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: false,
    });
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('connected'));
    expect(h.connectCalls()).toBe(1);

    // The host kicks Jordan; the refreshed detail shows him rejected, then his session
    // ends as removed (the order the roster frame and the disconnect arrive in).
    const kicked = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'kick');
    h.rerenderWith(kicked);
    endAsRemoved(h.session());
    await waitFor(phaseIs('removed'));

    const admitted = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'admit');
    h.rerenderWith(admitted);
    await waitFor(phaseIs('idle'));
    expect(h.connectCalls()).toBe(1);
  }, 15000);

  it('a turned-away page shows the ended view once the meeting ends', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const h = await mountJordan(demo, {
      title: 'Ended while turned away',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: true,
    });
    const denied = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'deny');
    h.rerenderWith(denied);
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('not_admitted'));
    h.rerenderWith({ ...denied, status: 'ended' });
    await waitFor(phaseIs('ended'));
  }, 15000);

  it('a refused join keeps the not-admitted view while the detail is still the old one', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const h = await mountJordan(demo, {
      title: 'Stale refusal',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: true,
    });
    // The host denies Jordan, but his page still holds the detail from before.
    const denied = await hostActionAndDetail(demo, h.runtime, h.meetingId, 'deny');
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('not_admitted'));
    h.rerenderWith(denied);
    phaseIs('not_admitted')();

    h.rerenderWith(await hostActionAndDetail(demo, h.runtime, h.meetingId, 'admit'));
    await waitFor(phaseIs('idle'));
  }, 15000);

  it('a second removal still shows the removed view while the detail says admitted', async () => {
    const user = userEvent.setup();
    const demo = createDemoRuntime();
    const h = await mountJordan(demo, {
      title: 'Removed twice',
      kind: 'instant',
      participantIds: [JORDAN_ID],
      isLobbyEnabled: false,
    });
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('connected'));
    h.rerenderWith(await hostActionAndDetail(demo, h.runtime, h.meetingId, 'kick'));
    endAsRemoved(h.session());
    await waitFor(phaseIs('removed'));

    // Jordan leaves the removed view himself, and only then does the host let him in.
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(phaseIs('idle'));
    h.rerenderWith(await hostActionAndDetail(demo, h.runtime, h.meetingId, 'admit'));
    await user.click(screen.getByRole('button', { name: 'Join now' }));
    await waitFor(phaseIs('connected'));

    // Settle the effects first: a wrong offer replaces the removed view right after it shows.
    await act(async () => {
      endAsRemoved(h.session());
    });
    phaseIs('removed')();
  }, 15000);
});

describe('detailPollMs for a turned-away page', () => {
  const detail = (status: 'idle' | 'live' | 'ended') =>
    ({ status, isLobbyEnabled: false }) as unknown as MeetingDetail;

  it('polls fast while declined or not admitted, and stops at ended', () => {
    expect(detailPollMs(detail('live'), 'declined', false)).toBe(detailPollConfig.fastMs);
    expect(detailPollMs(detail('idle'), 'not_admitted', false)).toBe(detailPollConfig.fastMs);
    expect(detailPollMs(detail('ended'), 'declined', false)).toBe(false);
    const expired = { ...detail('idle'), scheduleState: 'expired' } as MeetingDetail;
    expect(detailPollMs(expired, 'declined', false)).toBe(false);
  });

  it('does not poll while removed, so the removed view is not flipped to ended', () => {
    // A kick that empties the room ends the meeting; polling would advance the detail to
    // ended and replace the removed view. Roster frames still refresh this page.
    expect(detailPollMs(detail('live'), 'removed', false)).toBe(false);
  });
});
