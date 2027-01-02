import { afterEach, describe, expect, it } from 'bun:test';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MeetingDetail, MeetingMessage } from '../../../../api/clients/meetings';
import {
  meetingChatSeenStorageKey,
  readMeetingChatSeenSeq,
  useMeetingChatSeen,
  type MeetingChatSeenStorage,
  type UseMeetingChatSeenInput,
} from '../meetingChatSeen';
import { MeetingChatList } from '../MeetingChatList';
import { resetAllStores } from '../../../../store/resetRegistry';
import { fireEvent, render, screen } from '@testing-library/react';
import type { UserProfile } from '../../../../types/achilles';
import usersFixture from '../../../../demo/fixtures/users.json';
import { expectAbsent } from '../../../../test/expectAbsent';

const SELF = 'user-self';
const PEER = 'user-peer';
const STARTED_AT = '2036-06-15T02:00:00.000Z';

function fakeStorage(): MeetingChatSeenStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function makeMeeting(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: 'm-seen-hook',
    kind: 'instant',
    status: 'live',
    title: 'Seen Hook',
    hostId: PEER,
    calendarEventId: null,
    conversationId: null,
    isChatEnabled: true,
    isLobbyEnabled: false,
    isLocked: false,
    startedAt: STARTED_AT,
    endedAt: null,
    endReason: null,
    createdAt: '2036-06-15T01:50:00.000Z',
    updatedAt: '2036-06-15T03:00:00.000Z',
    participants: [
      { participantId: 'p-peer', userId: PEER, role: 'host', admissionState: 'admitted', isConnected: true },
      { participantId: 'p-self', userId: SELF, role: 'participant', admissionState: 'admitted', isConnected: false },
    ],
    ...overrides,
  } as MeetingDetail;
}

function msg(seq: number, overrides: Partial<MeetingMessage> = {}): MeetingMessage {
  return {
    id: `mm-${seq}`,
    meetingId: 'm-seen-hook',
    sessionNumber: 1,
    senderId: PEER,
    body: `message ${seq}`,
    createdAt: '2036-06-15T02:10:00.000Z',
    seq,
    ...overrides,
  };
}

function input(overrides: Partial<UseMeetingChatSeenInput> = {}): UseMeetingChatSeenInput {
  return {
    meeting: makeMeeting(),
    currentUserId: SELF,
    messages: [msg(1), msg(2), msg(3)],
    panelOpen: false,
    atBottom: true,
    storage: fakeStorage(),
    ...overrides,
  };
}

function setVisibility(value: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

afterEach(() => {
  cleanup();
  delete (document as unknown as Record<string, unknown>).visibilityState;
});

describe('useMeetingChatSeen', () => {
  it('opening the panel at the bottom marks everything seen', () => {
    const storage = fakeStorage();
    const { result, rerender } = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage }),
    });
    expect(result.current.unreadCount).toBe(3);

    rerender(input({ storage, panelOpen: true, atBottom: true }));
    expect(result.current.unreadCount).toBe(0);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-seen-hook')).toBe(3);
  });

  it('a message arriving while scrolled up stays unread after the panel closes; at the bottom it does not', () => {
    const storage = fakeStorage();
    const { result, rerender } = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage, panelOpen: true, atBottom: true }),
    });
    expect(result.current.unreadCount).toBe(0);

    const withNew = [...input().messages, msg(4)];
    rerender(input({ storage, panelOpen: true, atBottom: false, messages: withNew }));
    expect(result.current.unreadCount).toBe(1);

    rerender(input({ storage, panelOpen: false, atBottom: false, messages: withNew }));
    expect(result.current.unreadCount).toBe(1);

    rerender(input({ storage, panelOpen: true, atBottom: true, messages: withNew }));
    expect(result.current.unreadCount).toBe(0);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-seen-hook')).toBe(4);
  });

  it('a hidden page does not mark as seen until it is visible again', () => {
    const storage = fakeStorage();
    const { result, rerender } = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage, panelOpen: true, atBottom: true }),
    });
    expect(result.current.unreadCount).toBe(0);

    setVisibility('hidden');
    const withNew = [...input().messages, msg(4)];
    rerender(input({ storage, panelOpen: true, atBottom: true, messages: withNew }));
    expect(result.current.unreadCount).toBe(1);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-seen-hook')).toBe(3);

    setVisibility('visible');
    rerender(input({ storage, panelOpen: true, atBottom: true, messages: withNew }));
    expect(result.current.unreadCount).toBe(0);
  });

  it('after a reload read messages stay read', () => {
    const storage = fakeStorage();
    const first = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage, panelOpen: true, atBottom: true }),
    });
    expect(first.result.current.unreadCount).toBe(0);
    first.unmount();

    const second = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage }),
    });
    expect(second.result.current.unreadCount).toBe(0);
    expect(second.result.current.lastSeenSeq).toBe(3);
  });

  it('a store reset forgets every mark, also the one in memory, and leaves other keys alone', () => {
    globalThis.sessionStorage.setItem('achilles:other', 'kept');
    const { result, rerender } = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage: undefined, panelOpen: true, atBottom: true }),
    });
    expect(result.current.unreadCount).toBe(0);
    expect(readMeetingChatSeenSeq(undefined, SELF, 'm-seen-hook')).toBe(3);

    act(() => resetAllStores());
    expect(readMeetingChatSeenSeq(undefined, SELF, 'm-seen-hook')).toBe(0);
    expect(globalThis.sessionStorage.getItem('achilles:other')).toBe('kept');

    // The demo starts again: the same meeting, its numbers from 1.
    rerender(input({ storage: undefined, messages: [] }));
    rerender(input({ storage: undefined, messages: [msg(1)] }));
    expect(result.current.unreadCount).toBe(1);
  });

  it('another person on the same browser has their own value', () => {
    const storage = fakeStorage();
    const mine = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage, panelOpen: true, atBottom: true }),
    });
    expect(mine.result.current.unreadCount).toBe(0);

    const theirs = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage, currentUserId: PEER }),
    });
    // PEER sent every loaded message, so read the mark back instead of the count.
    expect(readMeetingChatSeenSeq(storage, PEER, 'm-seen-hook')).toBe(0);
    expect(storage.data.has(meetingChatSeenStorageKey(PEER, 'm-seen-hook'))).toBe(false);
  });

  it('a storage that throws breaks nothing', () => {
    const storage: MeetingChatSeenStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    const { result, rerender } = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage }),
    });
    expect(result.current.unreadCount).toBe(3);
    rerender(input({ storage, panelOpen: true, atBottom: true }));
    expect(result.current.unreadCount).toBe(0);
  });

  it('in the lobby nothing is marked seen, and the count appears once admitted', () => {
    const storage = fakeStorage();
    const waiting = makeMeeting({
      participants: [
        { participantId: 'p-peer', userId: PEER, role: 'host', admissionState: 'admitted', isConnected: true },
        { participantId: 'p-self', userId: SELF, role: 'participant', admissionState: 'waiting', isConnected: false },
      ] as MeetingDetail['participants'],
    });
    const { result, rerender } = renderHook((props: UseMeetingChatSeenInput) => useMeetingChatSeen(props), {
      initialProps: input({ storage, meeting: waiting, panelOpen: true, atBottom: true }),
    });
    expect(result.current.unreadCount).toBe(0);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-seen-hook')).toBe(0);

    rerender(input({ storage, meeting: makeMeeting(), panelOpen: false, atBottom: true }));
    expect(result.current.unreadCount).toBe(3);
  });
});


function getUserById(id: string): UserProfile {
  const found = usersFixture.find((u) => u.id === id);
  if (found) return found as unknown as UserProfile;
  return { id, name: id, initials: '??', role: 'Unknown', avatarColor: '#888888', status: 'available' } as unknown as UserProfile;
}

describe('MeetingChatList at-bottom reporting', () => {
  function scrollerOf(container: HTMLElement): HTMLElement {
    const el = container.querySelector<HTMLElement>('.overflow-y-auto');
    if (!el) throw new Error('chat scroller not found');
    return el;
  }

  function setMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop: number) {
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
    Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
    Object.defineProperty(el, 'scrollTop', { value: scrollTop, configurable: true, writable: true });
  }

  it('reports whether the list is at the bottom as the reader scrolls', () => {
    const reports: boolean[] = [];
    const messages = [msg(1), msg(2)];
    const view = render(
      <MeetingChatList
        meetingId="m-seen-hook"
        status="ready"
        messages={messages}
        unsent={[]}
        hasOlder={false}
        isLoadingOlder={false}
        olderFailed={false}
        onLoadOlder={() => {}}
        onReload={() => {}}
        onRetry={() => {}}
        onRemove={() => {}}
        currentUserId={SELF}
        timeZone="UTC"
        getUserById={getUserById}
        showToast={() => {}}
        onAtBottomChange={(atBottom) => reports.push(atBottom)}
      />
    );
    // Mounted above the fold of a panel it has no scroll room yet, which counts as the bottom.
    expect(reports).toContain(true);
    expect(screen.getByText('message 2')).toBeTruthy();

    const el = scrollerOf(view.container);
    setMetrics(el, 1000, 400, 0);
    fireEvent.scroll(el);
    expect(reports[reports.length - 1]).toBe(false);

    Object.defineProperty(el, 'scrollTop', { value: 560, configurable: true, writable: true });
    fireEvent.scroll(el);
    expect(reports[reports.length - 1]).toBe(true);

    Object.defineProperty(el, 'scrollTop', { value: 100, configurable: true, writable: true });
    fireEvent.scroll(el);
    expect(reports[reports.length - 1]).toBe(false);
  });

  it('shows message times in 24-hour HH:mm, midnight included', () => {
    const messages = [
      msg(1, { senderId: PEER, body: 'past midnight', createdAt: '2036-06-15T00:05:00.000Z' }),
      msg(2, { senderId: SELF, body: 'afternoon', createdAt: '2036-06-15T15:44:00.000Z' }),
    ];
    render(
      <MeetingChatList
        meetingId="m-seen-hook"
        status="ready"
        messages={messages}
        unsent={[]}
        hasOlder={false}
        isLoadingOlder={false}
        olderFailed={false}
        onLoadOlder={() => {}}
        onReload={() => {}}
        onRetry={() => {}}
        onRemove={() => {}}
        currentUserId={SELF}
        timeZone="UTC"
        getUserById={getUserById}
        showToast={() => {}}
      />
    );
    expect(screen.getByText('00:05')).toBeTruthy();
    expect(screen.getByText('15:44')).toBeTruthy();
    expectAbsent(screen.queryByText(/AM|PM/));
  });
});
