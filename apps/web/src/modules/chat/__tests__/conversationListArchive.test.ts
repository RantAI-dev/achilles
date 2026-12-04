// W2-11 (decision 13): a list refetch that started before an archive or unarchive patch keeps the patch,
// a second guard behind the invalidate that W2-10 runs after an archive event.
import { describe, expect, it } from 'bun:test';
import type { Conversation } from '../../../api/clients/chat';
import { mergeServerConversations } from '../state/conversationList';

function conv(n: number, over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-04T08:10:00.000Z';
  return {
    id: `0193b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`,
    kind: 'channel', name: `room ${n}`, description: '', peer: null, hasExternalGuests: false,
    memberCount: 2, lastSeq: 1, lastReadSeq: 1, unreadCount: 0, lastMessageAt: at, lastMessage: null,
    createdAt: at, updatedAt: at, archivedAt: null, archivedBy: null, ...over,
  };
}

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
