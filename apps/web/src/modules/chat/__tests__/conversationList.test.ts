// W2-1 acceptance (PR1, plan behaviour 15): the conversation list refetch is a three-way merge of the
// snapshot taken when the fetch started, the cache now, and the server answer. Written by the lead
// before the build; do not edit to make them pass.
import { describe, expect, it } from 'bun:test';
import type { Conversation } from '../../../api/clients/chat';
import { mergeServerConversations } from '../state/conversationList';

function conv(n: number, over: Partial<Conversation> = {}): Conversation {
  const at = `2026-12-04T08:${String(10 + n).padStart(2, '0')}:00.000Z`;
  return {
    id: `0193b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`,
    kind: 'channel',
    name: `room ${n}`,
    description: '',
    peer: null,
    hasExternalGuests: false,
    memberCount: 2,
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

const ids = (list: Conversation[]) => list.map((c) => c.id);

describe('mergeServerConversations(startSnapshot, current, server)', () => {
  it('drops a conversation the server no longer lists', () => {
    const a = conv(1);
    const b = conv(2);
    const merged = mergeServerConversations([a, b], [a, b], [a]);
    expect(ids(merged)).toEqual([a.id]);
  });

  it('keeps a conversation upserted while the fetch was in flight', () => {
    const a = conv(1);
    const fresh = conv(3);
    const merged = mergeServerConversations([a], [a, fresh], [a]);
    expect(ids(merged).sort()).toEqual([a.id, fresh.id].sort());
  });

  it('drops a conversation left while the fetch was in flight, even if the server still lists it', () => {
    const a = conv(1);
    const left = conv(2);
    const merged = mergeServerConversations([a, left], [a], [a, left]);
    expect(ids(merged)).toEqual([a.id]);
  });

  it('keeps the local row when its lastSeq is ahead of the server snapshot', () => {
    const serverRow = conv(1, { lastSeq: 1, unreadCount: 0 });
    const local = conv(1, { lastSeq: 3, unreadCount: 2, lastMessageAt: '2026-12-04T09:00:00.000Z' });
    const [merged] = mergeServerConversations([serverRow], [local], [serverRow]);
    expect(merged.lastSeq).toBe(3);
    expect(merged.unreadCount).toBe(2);
    expect(merged.lastMessageAt).toBe('2026-12-04T09:00:00.000Z');
  });

  it('starts from no cache: the server list, sorted by lastMessageAt desc', () => {
    const older = conv(1);
    const newer = conv(5);
    expect(ids(mergeServerConversations(undefined, undefined, [older, newer]))).toEqual([newer.id, older.id]);
  });
});

describe('mergeServerConversations: an archive patch that landed during the fetch', () => {
  const AT = '2026-12-04T09:30:00.000Z';

  it('keeps the cached archive fields over a list answer that started before the patch', () => {
    const start = conv(1, { archivedAt: null, archivedBy: null });
    const patched = { ...start, archivedAt: AT, archivedBy: 'u-admin' };
    const staleServer = conv(1, { archivedAt: null, archivedBy: null });
    const [merged] = mergeServerConversations([start], [patched], [staleServer]);
    expect(merged.archivedAt).toBe(AT);
    expect(merged.archivedBy).toBe('u-admin');
  });

  it('keeps the cached unarchive over a server answer that still shows the archive', () => {
    const start = conv(1, { archivedAt: AT, archivedBy: 'u-admin' });
    const patched = { ...start, archivedAt: null, archivedBy: null };
    const staleServer = conv(1, { archivedAt: AT, archivedBy: 'u-admin' });
    const [merged] = mergeServerConversations([start], [patched], [staleServer]);
    expect(merged.archivedAt).toBeNull();
    expect(merged.archivedBy).toBeNull();
  });

  it('takes the server archive state when nothing patched the cache during the fetch', () => {
    const start = conv(1, { archivedAt: null, archivedBy: null });
    const serverNow = conv(1, { archivedAt: AT, archivedBy: 'u-other' });
    const [merged] = mergeServerConversations([start], [start], [serverNow]);
    expect(merged.archivedAt).toBe(AT);
    expect(merged.archivedBy).toBe('u-other');
  });
});
