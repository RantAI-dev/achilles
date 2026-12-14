import { describe, expect, it } from 'bun:test';
import type { MeetingMessage } from '../../../../api/clients/meetings';
import {
  canAdvanceMeetingChatSeen,
  countMeetingChatUnread,
  formatMeetingChatUnreadBadge,
  meetingChatButtonLabel,
  meetingChatNewestSeq,
  meetingChatSeenStorageKey,
  readMeetingChatSeenSeq,
  writeMeetingChatSeenSeq,
  type MeetingChatSeenStorage,
} from '../meetingChatSeen';

const SELF = 'user-self';
const PEER = 'user-peer';
const STARTED_AT = '2036-06-15T02:00:00.000Z';

type Admission = 'admitted' | 'pending' | 'waiting' | 'rejected';

function meeting(overrides: {
  status?: 'idle' | 'live' | 'ended';
  startedAt?: string | null;
  admission?: Admission | null;
  role?: 'host' | 'participant';
  hostId?: string;
} = {}) {
  const participants =
    overrides.admission === null
      ? [{ participantId: 'p-peer', userId: PEER, role: 'host' as const, admissionState: 'admitted' as const, isConnected: true }]
      : [
          {
            participantId: 'p-peer',
            userId: PEER,
            role: 'host' as const,
            admissionState: 'admitted' as const,
            isConnected: true,
          },
          {
            participantId: 'p-self',
            userId: SELF,
            role: overrides.role ?? 'participant',
            admissionState: overrides.admission ?? 'admitted',
            isConnected: false,
          },
        ];
  return {
    status: overrides.status ?? 'live',
    startedAt: overrides.startedAt === undefined ? STARTED_AT : overrides.startedAt,
    hostId: overrides.hostId ?? PEER,
    participants,
  };
}

function msg(seq: number, overrides: Partial<MeetingMessage> = {}): MeetingMessage {
  return {
    id: `mm-${seq}`,
    meetingId: 'm-seen',
    sessionNumber: 2,
    senderId: PEER,
    body: `message ${seq}`,
    createdAt: '2036-06-15T02:10:00.000Z',
    seq,
    ...overrides,
  };
}

function count(messages: MeetingMessage[], lastSeenSeq = 0, over: Parameters<typeof meeting>[0] = {}) {
  return countMeetingChatUnread({ meeting: meeting(over), messages, currentUserId: SELF, lastSeenSeq });
}

describe('countMeetingChatUnread', () => {
  it("counts only other people's messages above the read mark", () => {
    const messages = [
      msg(1),
      msg(2, { senderId: SELF }),
      msg(3),
      msg(4, { senderId: SELF }),
      msg(5),
    ];
    expect(count(messages)).toBe(3);
    expect(count(messages, 3)).toBe(1);
    expect(count(messages, 5)).toBe(0);
  });

  it('counts only the running session, from startedAt on', () => {
    const messages = [
      msg(1, { sessionNumber: 1, createdAt: '2036-06-15T01:59:59.999Z' }),
      msg(2, { createdAt: STARTED_AT }),
      msg(3),
    ];
    expect(count(messages)).toBe(2);
  });

  it('counts nothing for an ended or idle meeting, or one that never started', () => {
    const messages = [msg(1), msg(2)];
    expect(count(messages, 0, { status: 'ended' })).toBe(0);
    expect(count(messages, 0, { status: 'idle' })).toBe(0);
    expect(count(messages, 0, { startedAt: null })).toBe(0);
  });

  it('a late joiner sees the running session earlier messages as unread', () => {
    expect(count([msg(1), msg(2), msg(3)])).toBe(3);
  });

  it('does not count messages hidden in a seq gap', () => {
    // seq 11 and 12 were never loaded (a session the person may not read); counting the loaded
    // log gives 2, where the difference of the two seq values would give 4.
    expect(count([msg(10), msg(13)], 9)).toBe(2);
  });

  it('a person in the lobby has no count until the host lets them in', () => {
    const messages = [msg(1), msg(2), msg(3)];
    expect(count(messages, 0, { admission: 'waiting' })).toBe(0);
    expect(count(messages, 0, { admission: 'pending' })).toBe(0);
    expect(count(messages, 0, { admission: 'admitted' })).toBe(3);
  });

  it('a removed person, and someone not in the meeting, have no count', () => {
    const messages = [msg(1), msg(2)];
    expect(count(messages, 0, { admission: 'rejected' })).toBe(0);
    expect(count(messages, 0, { admission: null })).toBe(0);
  });

  it('the host counts even outside the admitted state', () => {
    expect(count([msg(1)], 0, { role: 'host', admission: 'waiting', hostId: SELF })).toBe(1);
  });

  it('counts past ninety-nine in full; only the badge caps it', () => {
    const messages = Array.from({ length: 105 }, (_, i) => msg(i + 1));
    expect(count(messages)).toBe(105);
  });
});

describe('canAdvanceMeetingChatSeen', () => {
  it('depends on admission only, not on the meeting status the detail happens to show', () => {
    expect(canAdvanceMeetingChatSeen(meeting(), SELF)).toBe(true);
    expect(canAdvanceMeetingChatSeen(meeting({ status: 'idle', startedAt: null }), SELF)).toBe(true);
    expect(canAdvanceMeetingChatSeen(meeting({ status: 'ended' }), SELF)).toBe(true);
    expect(canAdvanceMeetingChatSeen(meeting({ admission: 'waiting' }), SELF)).toBe(false);
    expect(canAdvanceMeetingChatSeen(meeting({ admission: 'pending' }), SELF)).toBe(false);
    expect(canAdvanceMeetingChatSeen(meeting({ admission: 'rejected' }), SELF)).toBe(false);
    expect(canAdvanceMeetingChatSeen(meeting({ admission: null }), SELF)).toBe(false);
  });
});

describe('badge and button label', () => {
  it('shows the count up to 99, then 99+', () => {
    expect(formatMeetingChatUnreadBadge(0)).toBeNull();
    expect(formatMeetingChatUnreadBadge(-2)).toBeNull();
    expect(formatMeetingChatUnreadBadge(3)).toBe('3');
    expect(formatMeetingChatUnreadBadge(99)).toBe('99');
    expect(formatMeetingChatUnreadBadge(100)).toBe('99+');
    expect(formatMeetingChatUnreadBadge(105)).toBe('99+');
  });

  it('the button name says the number', () => {
    expect(meetingChatButtonLabel(0)).toBe('Chat');
    expect(meetingChatButtonLabel(1)).toBe('Chat, 1 unread message');
    expect(meetingChatButtonLabel(3)).toBe('Chat, 3 unread messages');
    expect(meetingChatButtonLabel(105)).toBe('Chat, 99+ unread messages');
  });
});

describe('meetingChatNewestSeq', () => {
  it('is the largest loaded seq, and 0 for an empty log', () => {
    expect(meetingChatNewestSeq([])).toBe(0);
    expect(meetingChatNewestSeq([msg(3), msg(9), msg(5)])).toBe(9);
  });
});

function fakeStorage(initial: Record<string, string> = {}): MeetingChatSeenStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

const throwingStorage: MeetingChatSeenStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('seen storage', () => {
  it('round-trips per person and meeting', () => {
    const storage = fakeStorage();
    writeMeetingChatSeenSeq(storage, SELF, 'm-1', 7);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-1')).toBe(7);
    expect(readMeetingChatSeenSeq(storage, PEER, 'm-1')).toBe(0);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-2')).toBe(0);
    expect(meetingChatSeenStorageKey(SELF, 'm-1')).not.toBe(meetingChatSeenStorageKey(PEER, 'm-1'));
  });

  it('never rewinds the stored mark', () => {
    const storage = fakeStorage();
    writeMeetingChatSeenSeq(storage, SELF, 'm-1', 10);
    writeMeetingChatSeenSeq(storage, SELF, 'm-1', 4);
    expect(readMeetingChatSeenSeq(storage, SELF, 'm-1')).toBe(10);
  });

  it('missing or garbage values read as 0', () => {
    expect(readMeetingChatSeenSeq(fakeStorage(), SELF, 'm-1')).toBe(0);
    expect(readMeetingChatSeenSeq(fakeStorage({ [meetingChatSeenStorageKey(SELF, 'm-1')]: 'abc' }), SELF, 'm-1')).toBe(0);
    expect(readMeetingChatSeenSeq(fakeStorage({ [meetingChatSeenStorageKey(SELF, 'm-1')]: '-3' }), SELF, 'm-1')).toBe(0);
    expect(readMeetingChatSeenSeq(fakeStorage({ [meetingChatSeenStorageKey(SELF, 'm-1')]: '12' }), SELF, 'm-1')).toBe(12);
  });

  it('a storage that throws breaks nothing', () => {
    expect(readMeetingChatSeenSeq(throwingStorage, SELF, 'm-1')).toBe(0);
    expect(() => writeMeetingChatSeenSeq(throwingStorage, SELF, 'm-1', 5)).not.toThrow();
    expect(readMeetingChatSeenSeq(null, SELF, 'm-1')).toBe(0);
    expect(() => writeMeetingChatSeenSeq(null, SELF, 'm-1', 5)).not.toThrow();
  });
});
