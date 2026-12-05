// W2-1 acceptance (PR1, plan behaviours 20 and 21): grouping messages into day sections and sender
// runs, and the read state of an own message. Written by the lead before the build; do not edit to
// make them pass.
import { describe, expect, it } from 'bun:test';
import type { Member, Message } from '../../../api/clients/chat';
import { groupMessages, membersWhoCanSee, readState } from '../state/messageGroups';

const A = '0193b2c4-0000-7000-8000-0000000000a1';
const B = '0193b2c4-0000-7000-8000-0000000000b2';
const C = '0193b2c4-0000-7000-8000-0000000000c3';

let nextSeq = 1;
function msg(senderId: string, createdAt: string): Message {
  const seq = nextSeq++;
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: '0193b2c4-0000-7000-8000-00000000c0de',
    seq,
    senderId,
    body: `m${seq}`,
    attachments: [],
    createdAt,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    rev: 0,
  };
}

function member(userId: string, lastReadSeq: number, isActive = true, hiddenThroughSeq: number | null = null): Member {
  return {
    userId,
    displayName: userId.slice(-2),
    isGuest: false,
    isExternal: false,
    isActive,
    lastReadSeq,
    hiddenThroughSeq,
    role: 'member',
  };
}

describe('groupMessages(messages, selfUserId, timeZone)', () => {
  it('breaks a run on sender change and on a gap over 5 minutes', () => {
    const list = [
      msg(A, '2026-12-04T10:00:00.000Z'),
      msg(A, '2026-12-04T10:04:00.000Z'),
      msg(A, '2026-12-04T10:10:00.000Z'),
      msg(B, '2026-12-04T10:11:00.000Z'),
    ];
    const sections = groupMessages(list, A, 'UTC');
    expect(sections).toHaveLength(1);
    expect(sections[0].dayKey).toBe('2026-12-04');
    expect(sections[0].runs.map((r) => r.messages.map((m) => m.body))).toEqual([
      [list[0].body, list[1].body],
      [list[2].body],
      [list[3].body],
    ]);
    expect(sections[0].runs.map((r) => [r.senderId, r.isSelf])).toEqual([
      [A, true],
      [A, true],
      [B, false],
    ]);
  });

  it('exactly 5 minutes apart stays in one run', () => {
    const list = [msg(A, '2026-12-04T10:00:00.000Z'), msg(A, '2026-12-04T10:05:00.000Z')];
    expect(groupMessages(list, A, 'UTC')[0].runs).toHaveLength(1);
  });

  it('splits sections on the local date of the given time zone', () => {
    // 23:30 UTC on the 3rd is 06:30 on the 4th in Jakarta (UTC+7); 00:10 UTC on the 4th is 07:10.
    const list = [msg(B, '2026-12-03T16:50:00.000Z'), msg(B, '2026-12-03T23:30:00.000Z'), msg(B, '2026-12-04T00:10:00.000Z')];
    const utc = groupMessages(list, A, 'UTC');
    expect(utc.map((s) => s.dayKey)).toEqual(['2026-12-03', '2026-12-04']);
    const jakarta = groupMessages(list, A, 'Asia/Jakarta');
    expect(jakarta.map((s) => s.dayKey)).toEqual(['2026-12-03', '2026-12-04']);
    expect(jakarta[1].runs.flatMap((r) => r.messages).map((m) => m.createdAt)).toEqual([
      '2026-12-03T23:30:00.000Z',
      '2026-12-04T00:10:00.000Z',
    ]);
  });

  it('returns no sections for no messages', () => {
    expect(groupMessages([], A, 'UTC')).toEqual([]);
  });
});

describe('readState(message, kind, members)', () => {
  it('dm: read when the peer cursor reaches the message', () => {
    const m = { seq: 5, senderId: A };
    expect(readState(m, 'dm', [member(A, 5), member(B, 4)])).toEqual({ readers: 0, total: 1 });
    expect(readState(m, 'dm', [member(A, 5), member(B, 5)])).toEqual({ readers: 1, total: 1 });
    expect(readState(m, 'ext_dm', [member(A, 5), member(B, 9)])).toEqual({ readers: 1, total: 1 });
  });

  it('channel: counts active members other than the sender', () => {
    const m = { seq: 5, senderId: A };
    const members = [member(A, 5), member(B, 5), member(C, 2), member('0193b2c4-0000-7000-8000-0000000000d4', 9, false)];
    expect(readState(m, 'channel', members)).toEqual({ readers: 1, total: 2 });
  });

  it('channel with nobody else: zero of zero', () => {
    expect(readState({ seq: 1, senderId: A }, 'channel', [member(A, 1)])).toEqual({ readers: 0, total: 0 });
  });

  it('channel: leaves out a member whose history cut hides the message (W2-21)', () => {
    // C joined with the history hidden at seq 5, so its cursor starts at 5 without reading seq 3.
    const members = [member(A, 9), member(B, 2), member(C, 5, true, 5)];
    expect(readState({ seq: 3, senderId: A }, 'channel', members)).toEqual({ readers: 0, total: 1 });
    expect(readState({ seq: 5, senderId: A }, 'channel', members)).toEqual({ readers: 0, total: 1 });
    expect(readState({ seq: 6, senderId: A }, 'channel', members)).toEqual({ readers: 0, total: 2 });
    // A reply follows its root: members who cannot see root 3 drop out before its reply at seq 7.
    expect(readState({ seq: 7, senderId: A }, 'channel', membersWhoCanSee(members, 3))).toEqual({ readers: 0, total: 1 });
  });
});
