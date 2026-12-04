import { describe, expect, it } from 'bun:test';
import type { Message } from '../../../api/clients/chat';
import { groupMessages } from '../state/messageGroups';

const A = '0193b2c4-0000-7000-8000-0000000000a1';

function makeMsg(seq: number, kind: Message['kind'], createdAt: string): Message {
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: '0193b2c4-0000-7000-8000-00000000c0de',
    seq,
    senderId: A,
    kind,
    body: `m${seq}`,
    attachments: [],
    createdAt,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    mentionUserIds: [],
    hasMentionAll: false,
    buzzedAt: null,
    rev: 0,
  };
}

describe('groupMessages with non-text message kinds', () => {
  it('breaks a run before and after a system or card message even from the same sender within 5 minutes', () => {
    const list = [
      makeMsg(1, 'text', '2026-12-04T10:00:00.000Z'),
      makeMsg(2, 'text', '2026-12-04T10:01:00.000Z'),
      makeMsg(3, 'system', '2026-12-04T10:01:30.000Z'),
      makeMsg(4, 'text', '2026-12-04T10:02:00.000Z'),
      makeMsg(5, 'card', '2026-12-04T10:02:30.000Z'),
      makeMsg(6, 'card', '2026-12-04T10:03:00.000Z'),
      makeMsg(7, 'text', '2026-12-04T10:03:30.000Z'),
    ];
    const sections = groupMessages(list, A, 'UTC');
    expect(sections).toHaveLength(1);
    expect(sections[0].runs.map((r) => r.messages.map((m) => m.seq))).toEqual([
      [1, 2],
      [3],
      [4],
      [5],
      [6],
      [7],
    ]);
  });
});
