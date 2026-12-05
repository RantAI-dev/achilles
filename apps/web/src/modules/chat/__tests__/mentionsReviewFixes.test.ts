// Review fixes for W2-1 PR3a: mention word boundaries, the 50-mention send guard, the
// pending-buzz reload race, and the demo route-24 row filter. Each test names the review finding
// it proves.
import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import orgFixture from '../../../demo/fixtures/org.json';
import usersFixture from '../../../demo/fixtures/users.json';
import { selectPendingBuzzRows } from '../../../demo/handlers/chatBuzz';
import { DemoStore } from '../../../demo/store';
import type { Transport } from '../../../api/http';
import { mentionRanges, MAX_MENTIONS_PER_MESSAGE, pruneMentions } from '../state/mentions';
import {
  dropDeletedMentionGroups,
  parseSendMentions,
  withGroupNotices,
} from '../../../demo/handlers/chatMentions';
import {
  createPendingBuzzReloadDelta,
  mergeReloadWithDeltas,
  pendingBuzzesQueryKey,
  type MessageBuzzAcknowledgedEvent,
  type MessageBuzzedEvent,
  type PendingBuzz,
  recordLiveBuzzAcknowledged,
  recordLiveBuzzed,
  recordLiveConversationLeft,
  reloadPendingBuzzes,
} from '../state/pendingBuzzes';

const ANN = '0193b2c4-0000-7000-8000-0000000000a1';
const VIEWER = '0193b2c4-0000-7000-8000-0000000000a1';
const OTHER = '0193b2c4-0000-7000-8000-0000000000b2';
const CONV_1 = '0193b2c4-0000-7000-8000-00000000c001';
const CONV_2 = '0193b2c4-0000-7000-8000-00000000c002';

function buzz(id: string, overrides: Partial<PendingBuzz> = {}): PendingBuzz {
  return {
    buzzId: id,
    conversationId: CONV_1,
    messageId: `0193b2c4-0000-7000-8000-00000000m${id.slice(-3)}`,
    senderId: OTHER,
    preview: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    ...overrides,
  };
}

function buzzedEvent(b: PendingBuzz, recipientId = VIEWER): MessageBuzzedEvent {
  return {
    conversationId: b.conversationId,
    messageId: b.messageId,
    senderId: b.senderId,
    buzzId: b.buzzId,
    recipientId,
    preview: b.preview,
    createdAt: b.createdAt,
  };
}

function ackedEvent(b: PendingBuzz, userId = VIEWER): MessageBuzzAcknowledgedEvent {
  return {
    conversationId: b.conversationId,
    messageId: b.messageId,
    buzzId: b.buzzId,
    userId,
    acknowledgedAt: '2026-12-04T10:06:00.000Z',
  };
}

describe('finding 1: pruneMentions matches @Display Name only on a word boundary', () => {
  it('drops a picked id whose name is only a prefix of a longer token', () => {
    const picked = [{ userId: ANN, displayName: 'Ann' }];
    expect(pruneMentions('Typing to @Annabelle now', picked)).toEqual([]);
  });

  it('keeps the id when the token ends at the end of the text', () => {
    const picked = [{ userId: ANN, displayName: 'Ann' }];
    expect(pruneMentions('Ping @Ann', picked)).toEqual([ANN]);
  });

  it('keeps the id before punctuation and whitespace', () => {
    const picked = [
      { userId: ANN, displayName: 'Ann' },
      { userId: OTHER, displayName: 'Bob Lee' },
    ];
    expect(pruneMentions('Thanks @Ann, and @Bob Lee!', picked)).toEqual([ANN, OTHER]);
  });

  it('still drops the id when digits or an underscore continue the token', () => {
    const picked = [{ userId: ANN, displayName: 'Ann' }];
    expect(pruneMentions('hey @Ann2', picked)).toEqual([]);
    expect(pruneMentions('hey @Ann_x', picked)).toEqual([]);
  });
});

describe('finding 2: mentionRanges highlights @Display Name only on a word boundary', () => {
  const nameOf = (id: string) => (id === ANN ? 'Ann' : null);

  it('does not highlight a longer token that merely starts with the name', () => {
    expect(mentionRanges('ping @Annabelle', [ANN], false, nameOf)).toEqual([]);
  });

  it('highlights the name before punctuation and at the end of the text', () => {
    expect(mentionRanges('hey @Ann.', [ANN], false, nameOf)).toEqual([
      { start: 4, end: 8, userId: ANN },
    ]);
    expect(mentionRanges('hey @Ann', [ANN], false, nameOf)).toEqual([
      { start: 4, end: 8, userId: ANN },
    ]);
  });
});

describe('finding 3: pruneMentions caps its output at the server limit of 50 ids', () => {
  it('returns at most 50 ids in pick order even when more names remain in the text', () => {
    const picked = Array.from({ length: 55 }, (_, i) => ({
      userId: `0193b2c4-0000-7000-8000-${String(i).padStart(12, '0')}`,
      displayName: `User${i}x`,
    }));
    const text = picked.map((p) => `@${p.displayName}`).join(' ');
    const out = pruneMentions(text, picked);
    expect(out).toHaveLength(MAX_MENTIONS_PER_MESSAGE);
    expect(out).toEqual(picked.slice(0, 50).map((p) => p.userId));
  });
});

describe('finding 5: reload merges live mid-flight buzz events instead of overwriting them', () => {
  const b1 = buzz('0193b2c4-0000-7000-8000-00000000b001');
  const b2 = buzz('0193b2c4-0000-7000-8000-00000000b002', { conversationId: CONV_2 });
  const b3 = buzz('0193b2c4-0000-7000-8000-00000000b003', { createdAt: '2026-12-04T10:05:00.000Z' });

  it('keeps a buzz that arrived while the GET was in flight', () => {
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzed(delta, buzzedEvent(b3), VIEWER);
    expect(mergeReloadWithDeltas([b1], delta)).toEqual([b3, b1]);
  });

  it('keeps additions recorded before the GET in newest-first order', () => {
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzed(delta, buzzedEvent(b3), VIEWER);
    recordLiveBuzzed(delta, buzzedEvent(b2), VIEWER);
    expect(mergeReloadWithDeltas([b1], delta)).toEqual([b2, b3, b1]);
  });

  it('does not resurrect a buzz that was acknowledged mid-flight', () => {
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzed(delta, buzzedEvent(b3), VIEWER);
    recordLiveBuzzAcknowledged(delta, ackedEvent(b3), VIEWER);
    expect(mergeReloadWithDeltas([b1], delta)).toEqual([b1]);
  });

  it('drops a fetched row the viewer acknowledged while the GET was in flight', () => {
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzAcknowledged(delta, ackedEvent(b1), VIEWER);
    expect(mergeReloadWithDeltas([b1, b3], delta)).toEqual([b3]);
  });

  it('drops fetched rows and mid-flight additions of a conversation left mid-flight', () => {
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzed(delta, buzzedEvent(b3), VIEWER);
    recordLiveConversationLeft(delta, CONV_2);
    expect(mergeReloadWithDeltas([b1, b2], delta)).toEqual([b3, b1]);
  });

  it('ignores events addressed to other users and returns the fetched array unchanged otherwise', () => {
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzed(delta, buzzedEvent(b3, OTHER), VIEWER);
    recordLiveBuzzAcknowledged(delta, ackedEvent(b1, OTHER), VIEWER);
    const fetched = [b1];
    expect(mergeReloadWithDeltas(fetched, delta)).toBe(fetched);
    expect(mergeReloadWithDeltas(fetched, createPendingBuzzReloadDelta())).toBe(fetched);
  });

  it('applies the recorded deltas to the fetched list when the reload succeeds', async () => {
    const qc = new QueryClient();
    const fetchedPage = { data: [b1], nextCursor: null };
    const transport: Transport = {
      async request<T>() {
        return fetchedPage as unknown as T;
      },
    };
    const delta = createPendingBuzzReloadDelta();
    recordLiveBuzzed(delta, buzzedEvent(b3), VIEWER);
    await reloadPendingBuzzes(transport, qc, 1, () => false, delta);
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(1))).toEqual([b3, b1]);
  });

  it('invalidates the query when the reload fails so the next mount refetches', async () => {
    const qc = new QueryClient();
    qc.setQueryData(pendingBuzzesQueryKey(1), [b1]);
    const transport: Transport = {
      async request() {
        throw new Error('network gone');
      },
    };
    await reloadPendingBuzzes(transport, qc, 1, () => false);
    expect(qc.getQueryState(pendingBuzzesQueryKey(1))?.isInvalidated).toBe(true);
    expect(qc.getQueryData<PendingBuzz[]>(pendingBuzzesQueryKey(1))).toEqual([b1]);
  });
});

describe('finding 7: demo mention-field errors use the same code as the Rust server', () => {
  it('reports invalid (not invalid_type) for a wrong mentionUserIds or hasMentionAll type', () => {
    const errors: { field: string; code: string }[] = [];
    parseSendMentions({ mentionUserIds: 'nope' }, errors as never);
    parseSendMentions({ mentionUserIds: [7] }, errors as never);
    parseSendMentions({ hasMentionAll: 'yes' }, errors as never);
    expect(errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      '/mentionUserIds:invalid',
      '/mentionUserIds/0:invalid',
      '/hasMentionAll:invalid',
    ]);
  });
});

describe('finding 8: demo route-24 selection mirrors the server SQL filters', () => {
  const ORG = orgFixture.id;
  const CONV_ID = '6a88a4ca-4c60-5e81-9089-5dd04144f953';
  const MSG_ID = 'c7a5e15d-1f00-5585-9c1c-fe09a9b389ee';
  const RECIPIENT = usersFixture.find((u) => u.email === 'jordan@rantai.test')!.id;

  function seedBuzzRow(store: DemoStore): string {
    const buzzId = crypto.randomUUID();
    const order = store.chat.nextOrder();
    store.chat.buzz.addBuzz({
      id: buzzId,
      conversationId: CONV_ID,
      messageId: MSG_ID,
      senderOrgId: ORG,
      senderId: usersFixture[2].id,
      isAll: false,
      createdAt: store.nowIso(),
      order,
      recipients: [
        {
          id: crypto.randomUUID(),
          buzzId,
          conversationId: CONV_ID,
          messageId: MSG_ID,
          orgId: ORG,
          userId: RECIPIENT,
          acknowledgedAt: null,
          order,
        },
      ],
    });
    return buzzId;
  }

  function freshStore(): DemoStore {
    const store = new DemoStore();
    seedBuzzRow(store);
    return store;
  }

  it('keeps an unacknowledged row for an active member whose roster row predates it', () => {
    const store = freshStore();
    const rows = store.chat.buzz.listRecipientRowsForUser(ORG, RECIPIENT);
    expect(selectPendingBuzzRows(store, ORG, RECIPIENT, rows)).toHaveLength(1);
  });

  it('drops every row when the caller org membership is deactivated', () => {
    const store = freshStore();
    const membership = store.findMembership(ORG, RECIPIENT)!;
    membership.deactivatedAt = store.nowIso();
    const rows = store.chat.buzz.listRecipientRowsForUser(ORG, RECIPIENT);
    expect(selectPendingBuzzRows(store, ORG, RECIPIENT, rows)).toEqual([]);
  });

  it('drops the row when the roster row is gone (left)', () => {
    const store = freshStore();
    const conv = store.chat.conversations.get(CONV_ID)!;
    const roster = store.chat.findMember(conv, ORG, RECIPIENT)!;
    conv.members = conv.members.filter((m) => m !== roster);
    const rows = store.chat.buzz.listRecipientRowsForUser(ORG, RECIPIENT);
    expect(selectPendingBuzzRows(store, ORG, RECIPIENT, rows)).toEqual([]);
  });

  it('drops the row when the roster row is newer than the recipient row (re-added)', () => {
    const store = freshStore();
    const conv = store.chat.conversations.get(CONV_ID)!;
    const roster = store.chat.findMember(conv, ORG, RECIPIENT)!;
    const recipientOrder = store.chat.buzz.listRecipientRowsForUser(ORG, RECIPIENT)[0].recipient.order;
    roster.joinedOrder = recipientOrder + 1;
    const rows = store.chat.buzz.listRecipientRowsForUser(ORG, RECIPIENT);
    expect(selectPendingBuzzRows(store, ORG, RECIPIENT, rows)).toEqual([]);
  });

  it('drops an acknowledged row', () => {
    const store = freshStore();
    const row = store.chat.buzz.listRecipientRowsForUser(ORG, RECIPIENT)[0];
    row.recipient.acknowledgedAt = store.nowIso();
    expect(selectPendingBuzzRows(store, ORG, RECIPIENT, [row])).toEqual([]);
  });
});

describe('W2-15: a repeated mention id is 400 duplicate on its index, as for attachments', () => {
  it('reports duplicate on the repeated mentionUserIds and mentionGroupIds entries', () => {
    const errors: { field: string; code: string }[] = [];
    const a = '0193b2c4-0000-7000-8000-0000000000a1';
    const b = '0193b2c4-0000-7000-8000-0000000000b2';
    const g = '0193b2c4-0000-7000-8000-0000000000c1';
    const parsed = parseSendMentions(
      { mentionUserIds: [a, b, a], mentionGroupIds: [g, g] },
      errors as never
    );
    expect(errors.map((e) => `${e.field}:${e.code}`)).toEqual([
      '/mentionGroupIds/1:duplicate',
      '/mentionUserIds/2:duplicate',
    ]);
    expect(parsed.rawMentionIds).toEqual([a, b]);
    expect(parsed.rawGroupIds).toEqual([g]);
  });
});

describe('W2-15: a group deleted after resolution is dropped before the write', () => {
  it('keeps a group that still exists and drops one deleted since it was resolved', async () => {
    const { DemoStore } = await import('../../../demo/store');
    const store = new DemoStore();
    const [groupId, group] = [...store.directory.userGroups.entries()][0];
    const resolved = [{ groupId, memberIds: [group.orgId], outsideCount: 2 }];
    expect(dropDeletedMentionGroups(store, group.orgId, resolved)).toEqual(resolved);

    store.directory.userGroups.delete(groupId);
    expect(dropDeletedMentionGroups(store, group.orgId, resolved)).toEqual([]);
  });
});

describe('W2-15: notices are returned only when there are some', () => {
  it('omits the field for no notices and includes the stored ones otherwise', () => {
    const message = { id: 'm1' };
    expect(withGroupNotices(message, [])).toEqual({ id: 'm1' });
    expect(withGroupNotices(message, [{ groupId: 'g1', notInConversation: 2 }])).toEqual({
      id: 'm1',
      groupMentionNotices: [{ groupId: 'g1', notInConversation: 2 }],
    });
  });
});
