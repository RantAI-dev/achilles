import { afterEach, describe, expect, it, mock } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { RuntimeHandle } from '../../../api/RuntimeProvider';
import { RuntimeProvider } from '../../../api/RuntimeProvider';
import type { MediaConnectOptions, MediaSession, MediaSessionAdapter, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { chatKeys } from '../../../api/queries/chatKeys';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import usersFixture from '../../../demo/fixtures/users.json';
import { AchillesProvider } from '../../../store/AchillesContext';
import { AccessProvider } from '../../../api/AccessProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { expectAbsent } from '../../../test/expectAbsent';
import { chatNav } from '../../chat/state/chatNav';
import { CallDock, type CallDockProps } from '../CallDock';
import { CALL_ID, DM_CONVERSATION_ID, JORDAN_ID, MEETING_ID, callOf, fakeTransport, snapshotOf } from './callFixtures';

const ALEX_ID = usersFixture[0].id;
const SAM_ID = 'sam-rivera-external';
const JOIN = `POST /v1/meetings/${MEETING_ID}/join`;

afterEach(() => {
  cleanup();
  chatNav.reset();
});

/** Shows where navigation landed, so a test can read the module and mode the dock asked for. */
function NavProbe() {
  const { activeModule, appMode, setAppMode } = useAchilles();
  return (
    <span>
      <span data-testid="nav-module">{activeModule}</span>
      <span data-testid="nav-mode">{appMode}</span>
      <button onClick={() => setAppMode('docs')}>Show docs</button>
    </span>
  );
}

function fakeMedia(participants?: MediaSessionSnapshot['participants']) {
  const connects: MediaConnectOptions[] = [];
  let leaves = 0;
  const snapshot: MediaSessionSnapshot = {
    connection: 'connected',
    participants: participants ?? [
      { identity: 'jordan-lee', userId: JORDAN_ID, isLocal: true, micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: false, isSpeaking: false, handRaised: false },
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
    /** The person's conversation list, seeded before the dock reads it. */
    conversations?: { id: string; kind?: string }[];
    /** False shows a shell where Chat answers on no door. */
    chatAccess?: boolean;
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
  if (over.conversations) {
    qc.setQueryData(chatKeys.conversations(0), over.conversations);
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
  const dock = (
    <>
      <NavProbe />
      <CallDock {...props} />
    </>
  );
  render(
    <QueryClientProvider client={qc}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <RuntimeProvider runtime={runtime}>
          {over.chatAccess === false ? (
            <AccessProvider config={{ mode: 'api', hybrid: false }} capabilities={[]} migrated={[]}>
              {dock}
            </AccessProvider>
          ) : (
            dock
          )}
        </RuntimeProvider>
      </AchillesProvider>
    </QueryClientProvider>
  );
  return { props, meetings, media, qc };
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
        { identity: 'alex-morgan', userId: ALEX_ID, isLocal: true, micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: false, isSpeaking: false, handRaised: false },
        { identity: 'sam-rivera', userId: SAM_ID, isLocal: false, micOn: true, cameraOn: false, screenSharing: false, screenShareAudioOn: false, isSpeaking: false, handRaised: false },
      ],
      externalName: 'Sam Rivera',
    });

    await waitFor(() => expect(screen.getByText('Sam Rivera')).toBeTruthy());
    expectAbsent(screen.queryByText('Someone'));
  });
});

describe('CallDock open chat', () => {
  const GROUP_CONVERSATION_ID = 'c-team-group';

  it('opens the DM conversation from the floating window without touching the media', async () => {
    const { media } = mountDock({ conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });

    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    expect(chatNav.getSnapshot().activeConversationId).toBe(DM_CONVERSATION_ID);
    expect(screen.getByTestId('nav-module').textContent).toBe('chat');
    expect(screen.getByTestId('nav-mode').textContent).toBe('prototype');
    expect(media.connects).toHaveLength(1);
    expect(media.leaves()).toBe(0);
  });

  it('opens the group conversation from the floating window', async () => {
    const group = callOf({
      conversationId: GROUP_CONVERSATION_ID,
      scope: 'group',
      state: 'active',
      myState: 'joined',
      answeredAt: '2026-12-08T09:00:00.000Z',
    });
    mountDock({ call: group, conversations: [{ id: GROUP_CONVERSATION_ID, kind: 'group' }] });

    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    expect(chatNav.getSnapshot().activeConversationId).toBe(GROUP_CONVERSATION_ID);
    expect(screen.getByTestId('nav-module').textContent).toBe('chat');
  });

  it('minimizes the expanded call first, keeps its corner, and opens the chat', async () => {
    const onViewChange = mock(() => {});
    const { media } = mountDock({
      conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }],
      view: { mode: 'expanded', corner: 'bl' },
      onViewChange,
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    expect(onViewChange).toHaveBeenCalledWith({ type: 'minimize' });
    expect(onViewChange).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'corner' }));
    expect(chatNav.getSnapshot().activeConversationId).toBe(DM_CONVERSATION_ID);
    expect(screen.getByTestId('nav-module').textContent).toBe('chat');
    expect(media.connects).toHaveLength(1);
    expect(media.leaves()).toBe(0);
  });

  it('shows no Open chat button before the conversation list has loaded', async () => {
    mountDock({});

    await waitFor(() => expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy());
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('shows no Open chat button when the conversation is not in the list', async () => {
    mountDock({ conversations: [{ id: 'someone-elses-chat', kind: 'dm' }] });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy());
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('shows no Open chat button without access to Chat, even when the list holds the conversation', async () => {
    mountDock({ chatAccess: false, conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy());
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('hides the button in the floating window while Chat already shows this conversation', async () => {
    mountDock({ conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });

    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('shows the button once the list loads, and hides it when the person is removed from the group', async () => {
    const { qc } = mountDock({});
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hang up' })).toBeTruthy());

    act(() => void qc.setQueryData(chatKeys.conversations(0), [{ id: DM_CONVERSATION_ID, kind: 'dm' }]));
    expect(await screen.findByRole('button', { name: 'Open chat' })).toBeTruthy();
    act(() => void qc.setQueryData(chatKeys.conversations(0), []));
    await waitFor(() => expectAbsent(screen.queryByRole('button', { name: 'Open chat' })));
  });

  it('offers the button again in the docs viewer and when Chat shows another conversation', async () => {
    mountDock({ conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));

    fireEvent.click(screen.getByRole('button', { name: 'Show docs' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(screen.getByTestId('nav-mode').textContent).toBe('prototype');
    act(() => chatNav.setActiveConversationId('another-chat'));
    expect(screen.getByRole('button', { name: 'Open chat' })).toBeTruthy();
  });

  it.each([
    ['the room', null, 'Message input'],
    ['the open thread', 'root-message', 'Thread reply input'],
  ])('moves focus to the composer of %s, also when Chat mounts late', async (_where, rootId, label) => {
    chatNav.setActiveConversationId(DM_CONVERSATION_ID);
    chatNav.setOpenThread(rootId);
    mountDock({ conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    await new Promise((resolve) => setTimeout(resolve, 60));

    const inputs = ['Message input', 'Thread reply input'].map((name) => {
      const input = document.createElement('input');
      input.setAttribute('aria-label', name);
      document.body.append(input);
      return input;
    });
    try {
      await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe(label));
    } finally {
      for (const input of inputs) input.remove();
    }
  });

  it('offers the button in another module although Chat last showed this conversation', async () => {
    chatNav.setActiveConversationId(DM_CONVERSATION_ID);
    mountDock({ conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });

    expect(screen.getByTestId('nav-module').textContent).not.toBe('chat');
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
    expect(screen.getByTestId('nav-module').textContent).toBe('chat');
  });

  it('keeps the button in the expanded view while Chat already shows this conversation', async () => {
    chatNav.setActiveConversationId(DM_CONVERSATION_ID);
    mountDock({
      conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }],
      view: { mode: 'expanded', corner: 'br' },
      onViewChange: mock(() => {}),
    });

    expect(await screen.findByRole('button', { name: 'Open chat' })).toBeTruthy();
  });

  it('shows no Open chat button on the Connecting pill', async () => {
    mountDock({ owned: false, phase: 'connecting' });

    await settle();
    expect(screen.getByText('Connecting…')).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
  });

  it('shows no Open chat button on the Rejoin pill', async () => {
    mountDock({ owned: false, phase: 'rejoinable', conversations: [{ id: DM_CONVERSATION_ID, kind: 'dm' }] });

    await settle();
    expect(screen.getByRole('button', { name: 'Rejoin call' })).toBeTruthy();
    expectAbsent(screen.queryByRole('button', { name: 'Open chat' }));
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
