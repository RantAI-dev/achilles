// W2-1 acceptance (PR2, plan behaviours W1-W5): merging message state that changes outside `seq`
// (reactions, pins, reply stats) by `rev`, hiding replies from the main timeline, thread logs, and
// what a reconnect refetches. Written by the lead before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import type { Message } from '../../../api/clients/chat';
import {
  applyCreated,
  EMPTY_LOG,
  mergeLatest,
  mergeNewer,
  mergeOlder,
  type MessageLog,
  resolvePending,
} from '../state/messageLog';
import { applyUpdated, mainTimeline, mergeRefresh } from '../state/messagePatches';
import { applyThreadCreated, EMPTY_THREAD_LOG, mergeThreadPage, threadNeedsCatchUp } from '../state/threadLog';
import { planResync } from '../state/resyncPlan';
import { groupMessages } from '../state/messageGroups';

const A = '0193b2c4-0000-7000-8000-0000000000a1';
const B = '0193b2c4-0000-7000-8000-0000000000b2';
const CONV = '0193b2c4-0000-7000-8000-00000000c0de';

function idFor(seq: number): string {
  return `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`;
}

function msg(seq: number, over: Partial<Message> = {}): Message {
  return {
    id: idFor(seq),
    conversationId: CONV,
    seq,
    senderId: A,
    body: `m${seq}`,
    attachments: [],
    createdAt: `2026-12-04T10:${String(seq).padStart(2, '0')}:00.000Z`,
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    rev: 0,
    ...over,
  };
}

function loaded(messages: Message[]): MessageLog {
  return mergeLatest(EMPTY_LOG, messages, null);
}

const revOf = (log: MessageLog, seq: number) => log.messages.find((m) => m.seq === seq)?.rev;

describe('W1: every messageLog merge keeps the highest rev per id', () => {
  const newer = msg(2, { rev: 3, pinnedAt: '2026-12-04T11:00:00.000Z', pinnedBy: B });
  const older = msg(2, { rev: 1 });

  it('mergeLatest, both orders', () => {
    expect(revOf(mergeLatest(loaded([msg(1), newer]), [msg(1), older], null), 2)).toBe(3);
    expect(revOf(mergeLatest(loaded([msg(1), older]), [msg(1), newer], null), 2)).toBe(3);
  });

  it('mergeNewer, both orders', () => {
    expect(revOf(mergeNewer(loaded([msg(1), newer]), [older, msg(3)]), 2)).toBe(3);
    expect(revOf(mergeNewer(loaded([msg(1), older]), [newer, msg(3)]), 2)).toBe(3);
  });

  it('mergeOlder, both orders', () => {
    expect(revOf(mergeOlder(loaded([newer, msg(3)]), [msg(1), older], null), 2)).toBe(3);
    expect(revOf(mergeOlder(loaded([older, msg(3)]), [msg(1), newer], null), 2)).toBe(3);
  });

  it('resolvePending and applyCreated never replace a higher rev', () => {
    expect(revOf(resolvePending(loaded([msg(1), newer]), 'k', older), 2)).toBe(3);
    expect(revOf(resolvePending(loaded([msg(1), older]), 'k', newer), 2)).toBe(3);
    expect(revOf(applyCreated(loaded([msg(1), newer]), older).log, 2)).toBe(3);
  });

  it('applyUpdated applies only a greater rev', () => {
    const log = loaded([msg(1), msg(2, { rev: 2 })]);
    expect(applyUpdated(log, msg(2, { rev: 2, body: 'stale' })).log).toBe(log);
    expect(applyUpdated(log, msg(2, { rev: 1 })).log).toBe(log);
    const next = applyUpdated(log, msg(2, { rev: 3, replyCount: 4 }));
    expect(next.dirty).toBe(false);
    expect(next.log.messages[1]).toMatchObject({ rev: 3, replyCount: 4 });
    expect(next.log.loadedSeq).toBe(log.loadedSeq);
  });

  it('mergeRefresh replaces overlapping ids by rev and keeps the rest', () => {
    const log = loaded([msg(1, { rev: 5 }), msg(2), msg(3)]);
    const refreshed = mergeRefresh(log, [msg(1, { rev: 4 }), msg(2, { rev: 1 }), msg(3), msg(4)], null);
    expect(refreshed.messages.map((m) => [m.seq, m.rev])).toEqual([
      [1, 5],
      [2, 1],
      [3, 0],
      [4, 0],
    ]);
    expect(refreshed.loadedSeq).toBe(4);
    expect(refreshed.loaded).toBe(true);
  });
});

describe('W2: the main timeline hides replies', () => {
  it('replies advance loadedSeq but are not shown', () => {
    let log = loaded([msg(1)]);
    log = applyCreated(log, msg(2, { threadRootId: idFor(1), senderId: B })).log;
    log = applyCreated(log, msg(3)).log;
    expect(log.loadedSeq).toBe(3);
    expect(mainTimeline(log.messages).map((m) => m.seq)).toEqual([1, 3]);
  });

  it('grouping runs after the filter, so a hidden reply never splits a run', () => {
    const list = [
      msg(1, { createdAt: '2026-12-04T10:00:00.000Z' }),
      msg(2, { senderId: B, threadRootId: idFor(1), createdAt: '2026-12-04T10:01:00.000Z' }),
      msg(3, { createdAt: '2026-12-04T10:02:00.000Z' }),
    ];
    const sections = groupMessages(mainTimeline(list), A, 'UTC');
    expect(sections).toHaveLength(1);
    expect(sections[0].runs).toHaveLength(1);
    expect(sections[0].runs[0].messages.map((m) => m.seq)).toEqual([1, 3]);
  });
});

describe('W3: what a reconnect refetches', () => {
  it('the open conversation, the open thread and the open pin list; other logs unload', () => {
    const plan = planResync({
      openConversationId: 'c1',
      openThreadRootId: 'r1',
      pinsOpen: true,
      loadedConversationIds: ['c1', 'c2', 'c3'],
    });
    expect(plan).toEqual({ refetchLatest: 'c1', refetchThread: 'r1', refetchPins: 'c1', unload: ['c2', 'c3'] });
  });

  it('nothing open: every loaded log unloads', () => {
    const plan = planResync({ openConversationId: null, openThreadRootId: null, pinsOpen: false, loadedConversationIds: ['c2'] });
    expect(plan).toEqual({ refetchLatest: null, refetchThread: null, refetchPins: null, unload: ['c2'] });
  });
});

describe('W4: thread logs', () => {
  const root = msg(1, { replyCount: 2 });
  const r2 = msg(2, { threadRootId: root.id });
  const r5 = msg(5, { threadRootId: root.id });
  const otherRoot = msg(6, { threadRootId: idFor(4) });

  it('appends a reply to its own loaded root only, in seq order, without duplicates', () => {
    let log = mergeThreadPage(EMPTY_THREAD_LOG(root.id), [r2], null);
    log = applyThreadCreated(log, r5);
    log = applyThreadCreated(log, r5);
    log = applyThreadCreated(log, otherRoot);
    expect(log.replies.map((m) => m.seq)).toEqual([2, 5]);
  });

  it('ignores replies before the first page loads', () => {
    const log = applyThreadCreated(EMPTY_THREAD_LOG(root.id), r2);
    expect(log.loaded).toBe(false);
    expect(log.replies).toEqual([]);
  });

  it('asks for a catch-up when the root counts more replies than it holds', () => {
    const log = mergeThreadPage(EMPTY_THREAD_LOG(root.id), [r2], null);
    expect(threadNeedsCatchUp(log, root)).toEqual({ afterSeq: 2 });
    expect(threadNeedsCatchUp(mergeThreadPage(log, [r5], null), root)).toBeNull();
    expect(threadNeedsCatchUp(EMPTY_THREAD_LOG(root.id), root)).toBeNull();
  });
});

describe('W5: an update for a message that is not loaded marks the log dirty', () => {
  it('loaded log, unknown id', () => {
    const log = loaded([msg(1)]);
    const res = applyUpdated(log, msg(9, { rev: 1 }));
    expect(res).toEqual({ log, dirty: true });
  });

  it('unloaded log: nothing to mark', () => {
    const res = applyUpdated(EMPTY_LOG, msg(9, { rev: 1 }));
    expect(res).toEqual({ log: EMPTY_LOG, dirty: false });
  });
});
