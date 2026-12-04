import { describe, expect, it } from 'bun:test';
import type { Message } from '../../../api/clients/chat';
import { EMPTY_LOG, mergeLatest } from '../state/messageLog';
import { needsOlderPage } from '../state/fillTimeline';

function msg(seq: number, threadRootId: string | null = null): Message {
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: '0193b2c4-0000-7000-8000-00000000c0de',
    seq,
    senderId: '0193b2c4-0000-7000-8000-0000000000a1',
    kind: 'text',
    body: `m${seq}`,
    attachments: [],
    createdAt: '2026-12-04T10:00:00.000Z',
    threadRootId,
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

describe('needsOlderPage', () => {
  const root = msg(1).id;
  const mostlyReplies = [msg(1), ...Array.from({ length: 30 }, (_, i) => msg(i + 2, root))];

  it('asks for older pages while replies hide most of the newest page', () => {
    const log = mergeLatest(EMPTY_LOG, mostlyReplies, 'older');
    expect(needsOlderPage(log, 0)).toBe(true);
    expect(needsOlderPage(log, 3)).toBe(false);
  });

  it('stops when enough messages are visible or nothing older exists', () => {
    const many = Array.from({ length: 20 }, (_, i) => msg(i + 1));
    expect(needsOlderPage(mergeLatest(EMPTY_LOG, many, 'older'), 0)).toBe(false);
    expect(needsOlderPage(mergeLatest(EMPTY_LOG, mostlyReplies, null), 0)).toBe(false);
    expect(needsOlderPage(undefined, 0)).toBe(false);
  });
});
