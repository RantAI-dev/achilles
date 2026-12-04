// W1-9 acceptance: the per-conversation message log and the loadedSeq rule of docs/chat.md ("Client
// rule"). Written by the lead before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import type { Message } from '../../../api/clients/chat';
import {
  EMPTY_LOG,
  addPending,
  applyCreated,
  failPending,
  mergeLatest,
  mergeNewer,
  mergeOlder,
  resolvePending,
} from '../state/messageLog';

const CONV = '0193b2c4-0000-7000-8000-00000000c0de';

function msg(seq: number, body = `m${seq}`): Message {
  return {
    id: `0193b2c4-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    conversationId: CONV,
    seq,
    senderId: '0193b2c4-0000-7000-8000-0000000000a1',
    body,
    attachments: [],
    createdAt: '2026-12-04T08:30:00.000Z',
    threadRootId: null,
    replyCount: 0,
    lastReplyAt: null,
    reactions: [],
    pinnedAt: null,
    pinnedBy: null,
    rev: 0,
  };
}

function range(from: number, to: number): Message[] {
  return Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
}

const seqs = (log: { messages: Message[] }) => log.messages.map((m) => m.seq);

describe('messageLog', () => {
  it('starts empty at loadedSeq 0', () => {
    expect(EMPTY_LOG.messages).toEqual([]);
    expect(EMPTY_LOG.loadedSeq).toBe(0);
    expect(EMPTY_LOG.pending).toEqual([]);
  });

  it('takes loadedSeq from the latest page, not from Conversation.lastSeq', () => {
    const log = mergeLatest(EMPTY_LOG, range(51, 100), 'older-cursor');
    expect(log.loadedSeq).toBe(100);
    expect(seqs(log)).toEqual(range(51, 100).map((m) => m.seq));
    expect(log.olderCursor).toBe('older-cursor');
    expect(log.hasOlder).toBe(true);
    const empty = mergeLatest(EMPTY_LOG, [], null);
    expect(empty.loadedSeq).toBe(0);
    expect(empty.hasOlder).toBe(false);
  });

  it('appends the next seq, ignores a duplicate, and reports a gap without changing the log', () => {
    const base = mergeLatest(EMPTY_LOG, range(1, 3), null);
    const next = applyCreated(base, msg(4));
    expect(next.gap).toBe(false);
    expect(next.log.loadedSeq).toBe(4);
    expect(seqs(next.log)).toEqual([1, 2, 3, 4]);

    const dup = applyCreated(next.log, msg(4));
    expect(dup.gap).toBe(false);
    expect(seqs(dup.log)).toEqual([1, 2, 3, 4]);
    const old = applyCreated(next.log, msg(2));
    expect(seqs(old.log)).toEqual([1, 2, 3, 4]);

    const gap = applyCreated(next.log, msg(6));
    expect(gap.gap).toBe(true);
    expect(gap.log).toEqual(next.log);
  });

  it('merges an afterSeq page by seq, without duplicates, and advances loadedSeq through it', () => {
    const base = mergeLatest(EMPTY_LOG, range(1, 4), null);
    const filled = mergeNewer(base, [msg(4), msg(5), msg(6)]);
    expect(seqs(filled)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(filled.loadedSeq).toBe(6);
    const again = mergeNewer(filled, [msg(6), msg(7)]);
    expect(seqs(again)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(again.loadedSeq).toBe(7);
  });

  it('prepends an older page and keeps loadedSeq', () => {
    const base = mergeLatest(EMPTY_LOG, range(51, 60), 'c1');
    const older = mergeOlder(base, range(1, 50), null);
    expect(seqs(older)).toEqual(range(1, 60).map((m) => m.seq));
    expect(older.loadedSeq).toBe(60);
    expect(older.hasOlder).toBe(false);
    expect(older.olderCursor).toBeNull();
  });

  it('resolves a pending send into one message, whichever of the 201 and the event comes first', () => {
    const base = mergeLatest(EMPTY_LOG, range(1, 2), null);
    const pending = addPending(base, { key: 'k1', body: 'hi', attachmentIds: [], status: 'sending', retryable: true });
    expect(pending.pending.map((p) => p.key)).toEqual(['k1']);

    const answerFirst = resolvePending(pending, 'k1', msg(3, 'hi'));
    expect(answerFirst.pending).toEqual([]);
    expect(seqs(answerFirst)).toEqual([1, 2, 3]);
    expect(answerFirst.loadedSeq).toBe(3);
    expect(seqs(applyCreated(answerFirst, msg(3, 'hi')).log)).toEqual([1, 2, 3]);

    const eventFirst = applyCreated(pending, msg(3, 'hi')).log;
    const thenAnswer = resolvePending(eventFirst, 'k1', msg(3, 'hi'));
    expect(thenAnswer.pending).toEqual([]);
    expect(seqs(thenAnswer)).toEqual([1, 2, 3]);
  });

  it('holds a resolved message beyond a gap without moving loadedSeq until the gap is filled', () => {
    const base = mergeLatest(EMPTY_LOG, range(1, 2), null);
    const pending = addPending(base, { key: 'k1', body: 'late', attachmentIds: [], status: 'sending', retryable: true });
    const resolved = resolvePending(pending, 'k1', msg(5, 'late'));
    expect(seqs(resolved)).toEqual([1, 2, 5]);
    expect(resolved.loadedSeq).toBe(2);
    const filled = mergeNewer(resolved, [msg(3), msg(4), msg(5, 'late')]);
    expect(seqs(filled)).toEqual([1, 2, 3, 4, 5]);
    expect(filled.loadedSeq).toBe(5);
  });

  it('marks a pending send failed, retryable or not', () => {
    const pending = addPending(EMPTY_LOG, { key: 'k1', body: 'x', attachmentIds: ['b1'], status: 'sending', retryable: true });
    const failed = failPending(pending, 'k1', false);
    expect(failed.pending).toEqual([{ key: 'k1', body: 'x', attachmentIds: ['b1'], status: 'failed', retryable: false }]);
    expect(failed.messages).toEqual([]);
  });
});
