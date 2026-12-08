import { afterEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { RuntimeHandle } from '../../../api/RuntimeProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import type { MediaConnectOptions, MediaSession, MediaSessionAdapter, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { chatKeys } from '../../../api/queries/chatKeys';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { CallDock, type CallDockProps } from '../CallDock';
import { CALL_ID, JORDAN_ID, MEETING_ID, callOf, fakeTransport, snapshotOf } from './callFixtures';

const ALEX_ID = usersFixture[0].id;
const SAM_ID = 'sam-rivera-external';
const JOIN = `POST /v1/meetings/${MEETING_ID}/join`;

afterEach(() => {
  cleanup();
});

function fakeMedia(participants?: MediaSessionSnapshot['participants']) {
  const connects: MediaConnectOptions[] = [];
  let leaves = 0;
  const snapshot: MediaSessionSnapshot = {
    connection: 'connected',
    participants: participants ?? [
      { identity: 'jordan-lee', userId: JORDAN_ID, isLocal: true, micOn: true, cameraOn: false, screenSharing: false, isSpeaking: false, handRaised: false },
    ],
    reactions: [],
    mutedByHost: false,
    disconnectReason: null,
  };
  const session: MediaSession = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    setMicrophone: async () => {},
    setCamera: async () => {},
    setScreenShare: async () => {},
    setHandRaised: async () => {},
    sendReaction: async () => {},
    attach: () => () => {},
    leave: async () => {
      leaves += 1;
    },
  };
  const adapter: MediaSessionAdapter = {
    connect: async (opts) => {
      connects.push(opts);
      return session;
    },
  };
  return { adapter, connects, leaves: () => leaves };
}

const DETAIL = {
  id: MEETING_ID,
  status: 'live',
  participants: [],
} as unknown as MeetingDetail;

function mountDock(
  over: Partial<CallDockProps> & {
    call?: ReturnType<typeof callOf>;
    participants?: MediaSessionSnapshot['participants'];
    externalName?: string;
  } = {}
) {
  const meetings = fakeTransport({
    [JOIN]: () => ({ serverUrl: 'wss://rtc.example.test', token: 'token-1', identity: 'jordan-lee' }),
  });
  const media = fakeMedia(over.participants);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(meetingKeys.detail(0, MEETING_ID), DETAIL);
  if (over.externalName) {
    qc.setQueryData(chatKeys.conversations(0), [
      { id: 'ext-dm-sam', kind: 'ext_dm', peer: { userId: SAM_ID, displayName: over.externalName } },
    ]);
  }
  const runtime = {
    router: {
      auth: meetings.transport,
      forFeature: () => meetings.transport,
      external: () => () => Promise.reject(new Error('unused')),
    },
    setActingUser() {},
    resetDemo() {},
    mediaAdapter: () => media.adapter,
  } as unknown as RuntimeHandle;
  const props = {
    call: over.call ?? callOf({ state: 'active', myState: 'joined', answeredAt: '2026-12-08T09:00:00.000Z' }),
    phase: 'connecting' as const,
    userId: ALEX_ID,
    title: 'Jordan Lee',
    owned: true,
    audioOnly: false,
    rejoinNonce: null,
    onMediaConnected: mock(() => {}),
    onRejoin: mock(() => {}),
    onHangUp: mock(async () => {}),
    onRefresh: mock(() => {}),
    ...over,
  };
  render(
    <QueryClientProvider client={qc}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <RuntimeProvider runtime={runtime}>
          <CallDock {...props} />
        </RuntimeProvider>
      </AchillesProvider>
    </QueryClientProvider>
  );
  return { props, meetings, media };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe('CallDock joining the media', () => {
  it('joins once for a call this tab started or accepted, then reports the media connected', async () => {
    const { props, media } = mountDock();

    await waitFor(() => expect(media.connects).toHaveLength(1));
    expect(media.connects[0]).toMatchObject({ meetingId: MEETING_ID, micOn: true, cameraOn: false });
    await waitFor(() => expect(props.onMediaConnected).toHaveBeenCalledWith(CALL_ID));
  });

  it('does not join a call this tab did not start or accept, and offers Rejoin instead', async () => {
    const { props, meetings, media } = mountDock({ owned: false, phase: 'rejoinable' });

    await settle();
    expect(media.connects).toHaveLength(0);
    expect(meetings.requests).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Rejoin call' }));
    expect(props.onRejoin).toHaveBeenCalledTimes(1);
  });

  it('turns the camera off for an audio-only accept of a video call', async () => {
    const video = callOf({ mediaKind: 'video', state: 'active', myState: 'joined', answeredAt: '2026-12-08T09:00:00.000Z' });
    const { media } = mountDock({ call: video, audioOnly: true });

    await waitFor(() => expect(media.connects).toHaveLength(1));
    expect(media.connects[0].cameraOn).toBe(false);
  });

  it('turns the camera on for a video call accepted normally', async () => {
    const video = callOf({ mediaKind: 'video', state: 'active', myState: 'joined', answeredAt: '2026-12-08T09:00:00.000Z' });
    const { media } = mountDock({ call: video, audioOnly: false });

    await waitFor(() => expect(media.connects).toHaveLength(1));
    expect(media.connects[0].cameraOn).toBe(true);
  });

  it('Rejoin joins the media without any accept request', async () => {
    const { meetings, media } = mountDock({ owned: false, phase: 'rejoinable', rejoinNonce: 1 });

    await waitFor(() => expect(media.connects).toHaveLength(1));
    expect(meetings.requests).toEqual([JOIN]);
    expect(meetings.requests.some((r) => r.includes('/accept'))).toBe(false);
  });
});

describe('CallDock participant tiles', () => {
  it('shows a tile for an external participant by their cached name', async () => {
    mountDock({
      participants: [
        { identity: 'alex-morgan', userId: ALEX_ID, isLocal: true, micOn: true, cameraOn: false, screenSharing: false, isSpeaking: false, handRaised: false },
        { identity: 'sam-rivera', userId: SAM_ID, isLocal: false, micOn: true, cameraOn: false, screenSharing: false, isSpeaking: false, handRaised: false },
      ],
      externalName: 'Sam Rivera',
    });

    await waitFor(() => expect(screen.getByText('Sam Rivera')).toBeTruthy());
    expect(screen.queryByText('Someone')).toBeNull();
  });
});

describe('CallDock hang up', () => {
  it('leaves the call and then the media session', async () => {
    const { props, media } = mountDock();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));

    await waitFor(() => expect(props.onHangUp).toHaveBeenCalledWith(CALL_ID));
    await waitFor(() => expect(media.leaves()).toBeGreaterThanOrEqual(1));
  });
});
