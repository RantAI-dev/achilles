import { afterEach, describe, expect, it, mock } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MeetingDetail, MeetingMessage } from '../../../../api/clients/meetings';
import { expectAbsent } from '../../../../test/expectAbsent';
import type { UserProfile } from '../../../../types/achilles';
import usersFixture from '../../../../demo/fixtures/users.json';
import { getMeetingChatAccess } from '../meetingChatAccess';
import { MeetingChatPanel } from '../MeetingChatPanel';
import type { MeetingChatUnsent } from '../meetingChatSync';
import type { MeetingChat } from '../useMeetingChat';

const HOST = usersFixture[0];
const SELF = usersFixture[1];
const TIME_ZONE = 'Asia/Jakarta';

let meetingSeq = 0;

function getUserById(id: string): UserProfile {
  const found = usersFixture.find((u) => u.id === id);
  if (found) return found as unknown as UserProfile;
  return {
    id,
    name: id,
    initials: '??',
    role: 'Unknown',
    avatarColor: '#888888',
    status: 'available',
  } as unknown as UserProfile;
}

function makeMeeting(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  meetingSeq += 1;
  return {
    id: `m-panel-${meetingSeq}`,
    kind: 'instant',
    status: 'live',
    title: 'Panel Test',
    hostId: HOST.id,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: '2036-06-15T02:00:00.000Z',
    endedAt: null,
    endReason: null,
    createdAt: '2036-06-15T01:50:00.000Z',
    updatedAt: '2036-06-15T10:00:00.000Z',
    participants: [
      { participantId: 'p-host', userId: HOST.id, role: 'host', admissionState: 'admitted', isConnected: true },
      { participantId: 'p-self', userId: SELF.id, role: 'participant', admissionState: 'admitted', isConnected: false },
    ],
    ...overrides,
  } as MeetingDetail;
}

function participantWith(admissionState: MeetingDetail['participants'][number]['admissionState']): MeetingDetail['participants'] {
  return [
    { participantId: 'p-host', userId: HOST.id, role: 'host', admissionState: 'admitted', isConnected: true },
    { participantId: 'p-self', userId: SELF.id, role: 'participant', admissionState, isConnected: false },
  ] as MeetingDetail['participants'];
}

function makeMsg(overrides: Partial<MeetingMessage> & { seq: number }): MeetingMessage {
  return {
    id: `mm-${overrides.seq}`,
    meetingId: 'm-panel-x',
    sessionNumber: 1,
    senderId: HOST.id,
    body: `message ${overrides.seq}`,
    createdAt: '2036-06-15T10:00:00.000Z',
    ...overrides,
  };
}

interface ChatMocks {
  send: ReturnType<typeof mock>;
  retry: ReturnType<typeof mock>;
  remove: ReturnType<typeof mock>;
  loadOlder: ReturnType<typeof mock>;
  reload: ReturnType<typeof mock>;
}

function makeChat(
  meeting: MeetingDetail,
  currentUserId: string,
  mocks: ChatMocks,
  overrides: Partial<MeetingChat> = {}
): MeetingChat {
  return {
    status: 'ready',
    messages: [],
    unsent: [],
    hasOlder: false,
    isLoadingOlder: false,
    olderFailed: false,
    lastLive: null,
    access: getMeetingChatAccess(meeting, currentUserId),
    send: mocks.send,
    retry: mocks.retry,
    remove: mocks.remove,
    loadOlder: mocks.loadOlder,
    reload: mocks.reload,
    ...overrides,
  } as MeetingChat;
}

function makeMocks(): ChatMocks {
  return { send: mock(() => {}), retry: mock(() => {}), remove: mock(() => {}), loadOlder: mock(() => {}), reload: mock(() => {}) };
}

function renderPanel(options: {
  meeting?: MeetingDetail;
  currentUserId?: string;
  chatOverrides?: Partial<MeetingChat>;
  mocks?: ChatMocks;
  showToast?: ReturnType<typeof mock>;
  onTurnOnChat?: () => void;
}) {
  const meeting = options.meeting ?? makeMeeting();
  const currentUserId = options.currentUserId ?? SELF.id;
  const mocks = options.mocks ?? makeMocks();
  const showToast = options.showToast ?? mock(() => {});
  const chat = makeChat(meeting, currentUserId, mocks, options.chatOverrides);
  const view = render(
    <MeetingChatPanel
      meeting={meeting}
      chat={chat}
      currentUserId={currentUserId}
      timeZone={TIME_ZONE}
      getUserById={getUserById}
      showToast={showToast as never}
      onTurnOnChat={options.onTurnOnChat}
    />
  );
  return { view, meeting, mocks, showToast, currentUserId };
}

function rerenderPanel(
  view: ReturnType<typeof render>,
  options: { meeting: MeetingDetail; currentUserId?: string; chatOverrides?: Partial<MeetingChat>; mocks: ChatMocks }
) {
  const currentUserId = options.currentUserId ?? SELF.id;
  const chat = makeChat(options.meeting, currentUserId, options.mocks, options.chatOverrides);
  view.rerender(
    <MeetingChatPanel
      meeting={options.meeting}
      chat={chat}
      currentUserId={currentUserId}
      timeZone={TIME_ZONE}
      getUserById={getUserById}
      showToast={mock(() => {}) as never}
    />
  );
}

const originalClipboard = (globalThis.navigator as Navigator | undefined)?.clipboard;

function setClipboard(value: unknown) {
  Object.defineProperty(window.navigator, 'clipboard', { value, configurable: true });
}

afterEach(() => {
  cleanup();
  if (originalClipboard !== undefined) setClipboard(originalClipboard);
  else setClipboard(undefined);
});

describe('MeetingChatComposer', () => {
  it('Enter sends and empties the box', async () => {
    const user = userEvent.setup();
    const { mocks } = renderPanel({});
    const box = screen.getByLabelText('Message');
    await user.click(box);
    await user.type(box, 'hello panel');
    await user.keyboard('{Enter}');
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith('hello panel');
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('Shift+Enter does not send', async () => {
    const user = userEvent.setup();
    const { mocks } = renderPanel({});
    const box = screen.getByLabelText('Message');
    await user.click(box);
    await user.type(box, 'line one');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(mocks.send).not.toHaveBeenCalled();
    expect((box as HTMLTextAreaElement).value).toContain('\n');
  });

  it('Enter during IME composition does not send (isComposing and keyCode 229)', async () => {
    const user = userEvent.setup();
    const { mocks } = renderPanel({});
    const box = screen.getByLabelText('Message');
    await user.click(box);
    await user.type(box, 'composing');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(mocks.send).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect((box as HTMLTextAreaElement).value).toBe('composing');
  });

  it('4,001 characters cannot be sent and the counter shows the count', async () => {
    const user = userEvent.setup();
    const { mocks } = renderPanel({});
    const box = screen.getByLabelText('Message');
    fireEvent.change(box, { target: { value: 'a'.repeat(4001) } });
    expect(screen.getByText('4,001 / 4,000')).toBeTruthy();
    expect(screen.getByRole('button', { name: /send/i }).hasAttribute('disabled')).toBe(true);
    await user.click(box);
    await user.keyboard('{Enter}');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('the draft survives closing and reopening the panel', async () => {
    const user = userEvent.setup();
    const meeting = makeMeeting();
    const first = renderPanel({ meeting });
    const box = screen.getByLabelText('Message');
    await user.click(box);
    await user.type(box, 'keep this draft');
    first.view.unmount();
    renderPanel({ meeting });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('keep this draft');
  });

  it('two people in one tab have separate drafts', async () => {
    const user = userEvent.setup();
    const mocks = makeMocks();
    const meeting = makeMeeting();
    const { view } = renderPanel({ meeting, currentUserId: SELF.id, mocks });
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    await user.click(box);
    await user.type(box, 'draft from self');
    expect(box.value).toBe('draft from self');

    rerenderPanel(view, { meeting, currentUserId: HOST.id, mocks });
    const hostBox = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(hostBox.value).toBe('');
    await user.click(hostBox);
    await user.type(hostBox, 'draft from host');

    rerenderPanel(view, { meeting, currentUserId: SELF.id, mocks });
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('draft from self');
  });
});

describe('MeetingChatList rendering', () => {
  it('renders links with noopener, keeps **bold** literal, and copies the raw text', async () => {
    const user = userEvent.setup();
    const body = 'See https://example.com/x and **bold** text';
    const writeText = mock(async () => {});
    setClipboard({ writeText });
    const showToast = mock(() => {});
    renderPanel({
      chatOverrides: {
        messages: [makeMsg({ seq: 1, senderId: HOST.id, body, createdAt: '2036-06-15T03:00:00.000Z' })],
      },
      showToast,
    });
    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('https://example.com/x');
    expect(link.getAttribute('rel') ?? '').toContain('noopener');
    expectAbsent(document.querySelector('strong'));
    expect(screen.getByText(/See/)).toBeTruthy();
    expect(document.body.textContent).toContain('**bold**');

    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(body));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Message copied'));
  });

  it('a missing clipboard gives a message instead of crashing', async () => {
    const user = userEvent.setup();
    setClipboard(undefined);
    const showToast = mock(() => {});
    renderPanel({
      chatOverrides: { messages: [makeMsg({ seq: 1, body: 'copy me' })] },
      showToast,
    });
    await user.click(screen.getByRole('button', { name: 'Copy message' }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith('Could not copy the message', undefined, 'info')
    );
  });

  it('one divider per session, names, You, and times in the person time zone', () => {
    renderPanel({
      chatOverrides: {
        messages: [
          makeMsg({ seq: 1, sessionNumber: 1, senderId: HOST.id, body: 'first session', createdAt: '2036-06-15T03:00:00.000Z' }),
          makeMsg({ seq: 2, sessionNumber: 3, senderId: SELF.id, body: 'mine', createdAt: '2036-06-15T10:00:00.000Z' }),
          makeMsg({ seq: 3, sessionNumber: 3, senderId: HOST.id, body: 'peer again', createdAt: '2036-06-15T10:01:00.000Z' }),
        ],
      },
    });
    expect(screen.getAllByText(/Session 1 ·/)).toHaveLength(1);
    expect(screen.getAllByText(/Session 3 ·/)).toHaveLength(1);
    expectAbsent(screen.queryByText(/Session 2 ·/));
    expect(screen.getAllByText('You').length).toBeGreaterThan(0);
    expect(screen.getAllByText(HOST.name).length).toBeGreaterThan(0);
    // 03:00Z is 10:00 in Asia/Jakarta, in 24-hour HH:mm like the meeting bar clock.
    const time = screen.getByText('10:00');
    expect(time.getAttribute('datetime')).toBe('2036-06-15T03:00:00.000Z');
  });

  it('shows loading, empty, and error-with-retry states', async () => {
    const user = userEvent.setup();
    const loading = renderPanel({ chatOverrides: { status: 'loading' } });
    expect(screen.getByText('Loading messages…')).toBeTruthy();
    loading.view.unmount();

    const mocks = makeMocks();
    renderPanel({ chatOverrides: { status: 'error' }, mocks });
    expect(screen.getByText('Could not load messages.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mocks.reload).toHaveBeenCalledTimes(1);
  });

  it('offers a reload beside unsent rows and stored messages when loading failed', async () => {
    const user = userEvent.setup();
    const mocks = makeMocks();
    const unsent: MeetingChatUnsent[] = [
      { key: 'k1', body: 'did not send', status: 'failed', reason: 'Not sent.', canRetry: true, hasStarted: true },
    ];
    const first = renderPanel({ mocks, chatOverrides: { status: 'error', unsent } });
    expect(screen.getByText('did not send')).toBeTruthy();
    expect(screen.getByText('Could not load messages.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Reload messages' }));
    expect(mocks.reload).toHaveBeenCalledTimes(1);
    first.view.unmount();

    renderPanel({ chatOverrides: { status: 'error', messages: [makeMsg({ seq: 1 })] } });
    expect(screen.getByRole('button', { name: 'Reload messages' })).toBeTruthy();
  });

  it('shows No messages yet when ready and empty', () => {
    renderPanel({});
    expect(screen.getByText('No messages yet.')).toBeTruthy();
  });
});

describe('MeetingChatList older loading', () => {
  function scrollerOf(container: HTMLElement): HTMLElement {
    const row = container.querySelector('[data-message-id]');
    const el = row?.closest<HTMLElement>('.overflow-y-auto');
    if (!el) throw new Error('chat scroller not found');
    return el;
  }

  function setMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop: number) {
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: scrollTop, configurable: true, writable: true });
  }

  it('scrolling near the top loads older ones once at a time', async () => {
    const mocks = makeMocks();
    const meeting = makeMeeting();
    const chatOverrides: Partial<MeetingChat> = {
      messages: [makeMsg({ seq: 3, body: 'newest page' })],
      hasOlder: true,
    };
    const { view, meeting: m } = renderPanel({ meeting, chatOverrides, mocks });
    const el = scrollerOf(view.container);
    setMetrics(el, 1000, 400, 500);

    Object.defineProperty(el, 'scrollTop', { value: 10, configurable: true, writable: true });
    fireEvent.scroll(el);
    expect(mocks.loadOlder).toHaveBeenCalledTimes(1);

    rerenderPanel(view, {
      meeting: m,
      mocks,
      chatOverrides: { ...chatOverrides, isLoadingOlder: true },
    });
    Object.defineProperty(el, 'scrollTop', { value: 5, configurable: true, writable: true });
    fireEvent.scroll(el);
    expect(mocks.loadOlder).toHaveBeenCalledTimes(1);
  });

  it('a failed older load leaves the Load older messages button', async () => {
    const user = userEvent.setup();
    const mocks = makeMocks();
    renderPanel({
      mocks,
      chatOverrides: {
        messages: [makeMsg({ seq: 3 })],
        hasOlder: true,
        olderFailed: true,
      },
    });
    const button = screen.getByRole('button', { name: 'Load older messages' });
    expect(button.hasAttribute('disabled')).toBe(false);
    await user.click(button);
    expect(mocks.loadOlder).toHaveBeenCalledTimes(1);
  });

  it('a list shorter than the panel loads more by itself', async () => {
    const mocks = makeMocks();
    const meeting = makeMeeting();
    const chatOverrides: Partial<MeetingChat> = {
      messages: [makeMsg({ seq: 3, body: 'short list' })],
      hasOlder: true,
    };
    const { view, meeting: m } = renderPanel({ meeting, chatOverrides, mocks });
    const el = scrollerOf(view.container);
    setMetrics(el, 100, 400, 0);
    rerenderPanel(view, { meeting: m, mocks, chatOverrides });
    await waitFor(() => expect(mocks.loadOlder).toHaveBeenCalledTimes(1));
  });
});

describe('MeetingChatList unsent rows', () => {
  it('a failed message shows its reason, Try again, and Remove', async () => {
    const user = userEvent.setup();
    const mocks = makeMocks();
    const unsent: MeetingChatUnsent[] = [
      { key: 'k1', body: 'did not send', status: 'failed', reason: 'The host turned off chat.', canRetry: true, hasStarted: true },
    ];
    renderPanel({ mocks, chatOverrides: { unsent } });
    expect(screen.getByText('did not send')).toBeTruthy();
    expect(screen.getByText('The host turned off chat.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /try again/i }));
    expect(mocks.retry).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /remove/i }));
    expect(mocks.remove).toHaveBeenCalledWith('k1');
  });

  it('a failure that offers only Remove has no Try again', () => {
    const unsent: MeetingChatUnsent[] = [
      {
        key: 'k2',
        body: 'conflicted',
        status: 'failed',
        reason: 'This message could not be sent. Remove it and write it again.',
        canRetry: false,
        hasStarted: true,
      },
    ];
    renderPanel({ chatOverrides: { unsent } });
    expectAbsent(screen.queryByRole('button', { name: /try again/i }));
    expect(screen.getByRole('button', { name: /remove/i })).toBeTruthy();
    expect(screen.getByText('This message could not be sent. Remove it and write it again.')).toBeTruthy();
  });

  it('a sending message shows Sending…', () => {
    const unsent: MeetingChatUnsent[] = [
      { key: 'k3', body: 'on its way', status: 'sending', reason: null, canRetry: true, hasStarted: true },
    ];
    renderPanel({ chatOverrides: { unsent } });
    expect(screen.getByText('Sending…')).toBeTruthy();
  });
});

describe('MeetingChatPanel access states', () => {
  it('host turning chat off makes the attendee box read-only at once, keeping draft and focus', async () => {
    const user = userEvent.setup();
    const mocks = makeMocks();
    const meeting = makeMeeting();
    const { view } = renderPanel({ meeting, mocks });
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    await user.click(box);
    await user.type(box, 'keep me');
    expect(box.readOnly).toBe(false);

    const offMeeting = makeMeeting({ id: meeting.id, isChatEnabled: false, participants: meeting.participants, updatedAt: '2036-06-15T10:05:00.000Z' });
    rerenderPanel(view, { meeting: offMeeting, mocks });

    const boxAfter = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(boxAfter.readOnly).toBe(true);
    expect(boxAfter.value).toBe('keep me');
    expect(screen.getByText('The host turned off chat.')).toBeTruthy();
    expect(document.activeElement).toBe(boxAfter);
  });

  it('the host can still write with chat off and can turn it on from the panel', async () => {
    const user = userEvent.setup();
    const mocks = makeMocks();
    const onTurnOnChat = mock(() => {});
    const meeting = makeMeeting({ isChatEnabled: false });
    renderPanel({ meeting, currentUserId: HOST.id, mocks, onTurnOnChat });
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(box.readOnly).toBe(false);
    expect(screen.getByText('Chat is off for everyone else.')).toBeTruthy();
    await user.click(box);
    await user.type(box, 'host note');
    await user.keyboard('{Enter}');
    expect(mocks.send).toHaveBeenCalledWith('host note');
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(onTurnOnChat).toHaveBeenCalledTimes(1);
  });

  it('ended: reads with the ended notice and no box', () => {
    const meeting = makeMeeting({ status: 'ended', endedAt: '2036-06-15T11:00:00.000Z' });
    renderPanel({
      meeting,
      chatOverrides: { messages: [makeMsg({ seq: 1, body: 'before the end' })] },
    });
    expect(screen.getByText('This meeting has ended. You can still read the chat.')).toBeTruthy();
    expect(screen.getByText('before the end')).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Message'));
  });

  it('idle: reads with the not-running notice and no box', () => {
    const meeting = makeMeeting({ status: 'idle', startedAt: null });
    renderPanel({
      meeting,
      chatOverrides: { messages: [makeMsg({ seq: 1, body: 'earlier session' })] },
    });
    expect(screen.getByText('The meeting is not running. You can write when it starts.')).toBeTruthy();
    expect(screen.getByText('earlier session')).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Message'));
  });

  it('lobby: earlier sessions read, no box, and an empty lobby says when messages show', () => {
    const waiting = makeMeeting({ participants: participantWith('waiting') });
    const withHistory = renderPanel({
      meeting: waiting,
      chatOverrides: { messages: [makeMsg({ seq: 1, body: 'session four' })] },
    });
    expect(screen.getByText('You can write when the host lets you in.')).toBeTruthy();
    expect(screen.getByText('session four')).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Message'));
    withHistory.view.unmount();

    const emptyWaiting = makeMeeting({ participants: participantWith('pending') });
    renderPanel({ meeting: emptyWaiting });
    expect(screen.getByText('Messages show here when the host lets you in.')).toBeTruthy();
    expectAbsent(screen.queryByLabelText('Message'));
    cleanup();

    // No lobby to wait in between sessions and after the end.
    for (const status of ['idle', 'ended'] as const) {
      const view = renderPanel({ meeting: makeMeeting({ status, participants: participantWith('pending') }) });
      expect(screen.getByText('No messages yet.')).toBeTruthy();
      view.view.unmount();
    }
  });

  it('rejected: no list and no box, only the notice', () => {
    const meeting = makeMeeting({ participants: participantWith('rejected') });
    renderPanel({
      meeting,
      chatOverrides: { messages: [makeMsg({ seq: 1, body: 'must not show' })] },
    });
    expect(
      screen.getByText("You can't read this chat because the host removed you or did not let you in.")
    ).toBeTruthy();
    expectAbsent(screen.queryByText('must not show'));
    expectAbsent(screen.queryByLabelText('Message'));
  });
});

describe('MeetingChatPanel announcements', () => {
  it('announces new messages from others, not older pages and not the own one', async () => {
    const meeting = makeMeeting();
    const mocks = makeMocks();
    const first = makeMsg({ seq: 1, senderId: HOST.id, body: 'first' });
    const { view } = renderPanel({ meeting, mocks, chatOverrides: { messages: [first] } });
    const region = view.container.querySelector('[aria-live="polite"]');
    expect(region?.textContent).toBe('');

    const second = makeMsg({ seq: 2, senderId: HOST.id, body: 'fresh news', createdAt: '2036-06-15T10:01:00.000Z' });
    rerenderPanel(view, {
      meeting,
      mocks,
      chatOverrides: { messages: [first, second], lastLive: { message: second, at: 1001 } },
    });
    await waitFor(() => expect(region?.textContent).toBe(`${HOST.name}: fresh news`));

    const older = makeMsg({ seq: 0, senderId: HOST.id, body: 'older page', createdAt: '2036-06-15T09:59:00.000Z' });
    rerenderPanel(view, {
      meeting,
      mocks,
      chatOverrides: {
        messages: [older, first, second],
        lastLive: { message: second, at: 1001 },
      },
    });
    expect(region?.textContent).toBe(`${HOST.name}: fresh news`);

    const own = makeMsg({ seq: 3, senderId: SELF.id, body: 'my own', createdAt: '2036-06-15T10:02:00.000Z' });
    rerenderPanel(view, {
      meeting,
      mocks,
      chatOverrides: { messages: [older, first, second, own], lastLive: { message: own, at: 1002 } },
    });
    expect(region?.textContent).toBe(`${HOST.name}: fresh news`);
    expect(region?.textContent).not.toContain('my own');
  });

  it('announces two messages of the same millisecond, and the same text again', async () => {
    const meeting = makeMeeting();
    const mocks = makeMocks();
    const { view } = renderPanel({ meeting, mocks });
    const region = view.container.querySelector('[aria-live="polite"]');
    const show = (seq: number, body: string) => {
      const message = makeMsg({ seq, body });
      rerenderPanel(view, { meeting, mocks, chatOverrides: { messages: [message], lastLive: { message, at: 1001 } } });
    };
    show(1, 'ok');
    await waitFor(() => expect(region?.textContent).toBe(`${HOST.name}: ok`));
    const said = region?.firstElementChild;
    show(2, 'ok');
    await waitFor(() => expect(region?.firstElementChild).not.toBe(said));
    expect(region?.textContent).toBe(`${HOST.name}: ok`);
    show(3, 'bye');
    await waitFor(() => expect(region?.textContent).toBe(`${HOST.name}: bye`));
  });

  it('drops the last announcement when the host removes the reader', async () => {
    const meeting = makeMeeting();
    const mocks = makeMocks();
    const { view } = renderPanel({ meeting, mocks });
    const region = view.container.querySelector('[aria-live="polite"]');
    const message = makeMsg({ seq: 1, body: 'private plan' });
    rerenderPanel(view, {
      meeting,
      mocks,
      chatOverrides: { messages: [message], lastLive: { message, at: 1001 } },
    });
    await waitFor(() => expect(region?.textContent).toBe(`${HOST.name}: private plan`));
    rerenderPanel(view, { meeting: { ...meeting, participants: participantWith('rejected') }, mocks });
    await waitFor(() => expect(region?.textContent).toBe(''));
  });

  it('clears the announcement when lastLive becomes null and resets per user and meeting without moving focus', async () => {
    const mocks = makeMocks();
    const meetingA = makeMeeting();
    const { view } = renderPanel({ meeting: meetingA, mocks });
    const regionText = () => view.container.querySelector('[aria-live="polite"]')?.textContent;
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    box.focus();
    expect(document.activeElement).toBe(box);

    const msg1 = makeMsg({ seq: 1, body: 'meeting a news' });
    rerenderPanel(view, {
      meeting: meetingA,
      mocks,
      chatOverrides: { messages: [msg1], lastLive: { message: msg1, at: 1001 } },
    });
    await waitFor(() => expect(regionText()).toBe(`${HOST.name}: meeting a news`));

    // lastLive becoming null while still readable clears the live region.
    rerenderPanel(view, {
      meeting: meetingA,
      mocks,
      chatOverrides: { messages: [msg1], lastLive: null },
    });
    await waitFor(() => expect(regionText()).toBe(''));

    // Announce again, then switch meeting with an already-present lastLive: clears, does not read backlog, keeps focus.
    const msg2 = makeMsg({ seq: 2, body: 'before switch' });
    rerenderPanel(view, {
      meeting: meetingA,
      mocks,
      chatOverrides: { messages: [msg2], lastLive: { message: msg2, at: 1002 } },
    });
    await waitFor(() => expect(regionText()).toBe(`${HOST.name}: before switch`));

    const meetingB = makeMeeting();
    const alreadyThere = makeMsg({ seq: 1, meetingId: meetingB.id, body: 'already in B' });
    rerenderPanel(view, {
      meeting: meetingB,
      mocks,
      chatOverrides: { messages: [alreadyThere], lastLive: { message: alreadyThere, at: 2001 } },
    });
    await waitFor(() => expect(regionText()).toBe(''));
    expect(document.activeElement).toBe(screen.getByLabelText('Message'));

    // Switching currentUserId on the same meeting also resets without reading an already-present lastLive.
    const msg3 = makeMsg({ seq: 2, meetingId: meetingB.id, body: 'live in B' });
    rerenderPanel(view, {
      meeting: meetingB,
      mocks,
      chatOverrides: { messages: [msg3], lastLive: { message: msg3, at: 2002 } },
    });
    await waitFor(() => expect(regionText()).toBe(`${HOST.name}: live in B`));

    rerenderPanel(view, {
      meeting: meetingB,
      currentUserId: HOST.id,
      mocks,
      chatOverrides: { messages: [msg3], lastLive: { message: msg3, at: 2002 } },
    });
    await waitFor(() => expect(regionText()).toBe(''));
  });
});

describe('MeetingChatPanel buttons', () => {
  it('every button has a name', () => {
    renderPanel({
      chatOverrides: {
        messages: [makeMsg({ seq: 1, body: 'named buttons' })],
        unsent: [
          { key: 'k9', body: 'failed one', status: 'failed', reason: 'Not sent. Check your connection.', canRetry: true, hasStarted: true },
        ],
        hasOlder: true,
      },
    });
    const buttons = Array.from(document.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      const name = (button.getAttribute('aria-label') ?? button.textContent ?? '').trim();
      expect(name).not.toBe('');
    }
  });
});
