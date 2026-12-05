import { describe, expect, it } from 'bun:test';
import { findQuoteTarget, quoteSnippet, renderQuote, UNAVAILABLE_QUOTE } from '../chatQuotes';
import type { AttachmentResponse, ConversationMemberRecord, MessageRecord } from '../chatStore';
import { DemoStore } from '../store';
import { createDemoFetchWithStore } from '../transport';

const CONV = '11111111-1111-4111-8111-111111111111';
const SENDER = '22222222-2222-4222-8222-222222222222';

function att(filename: string, contentType: string): AttachmentResponse {
  return { blobId: crypto.randomUUID(), filename, contentType, sizeBytes: 1 };
}

function record(over: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    conversationId: CONV,
    seq: 1,
    threadSeq: 1,
    senderId: SENDER,
    kind: 'text',
    body: '',
    attachments: [],
    createdAt: '2026-12-05T00:00:00.000Z',
    card: null,
    system: null,
    ...over,
  };
}

describe('quote snippets', () => {
  it('trims the body and cuts it to 140 Unicode scalar values', () => {
    expect(quoteSnippet(record({ body: `  ${'é'.repeat(200)}  ` }))).toBe('é'.repeat(140));
    // An emoji is one scalar value, so 141 of them cut to 140 emoji, not to 70.
    expect(quoteSnippet(record({ body: '😀'.repeat(141) }))).toBe('😀'.repeat(140));
  });

  it('uses the attachment wording when the body is blank, and the body when it is not', () => {
    expect(quoteSnippet(record({ attachments: [att('plan.pdf', 'application/pdf')] }))).toBe('Sent a file: plan.pdf');
    expect(quoteSnippet(record({ attachments: [att('a.png', 'image/png'), att('b.png', 'image/png')] }))).toBe('Sent 2 images');
    expect(quoteSnippet(record({ body: 'look', attachments: [att('a.png', 'image/png')] }))).toBe('look');
    expect(quoteSnippet(record())).toBeNull();
  });

  it('cuts the attachment wording to 140 as well, so a long filename cannot overflow the snippet', () => {
    const snippet = quoteSnippet(record({ attachments: [att(`${'x'.repeat(200)}.pdf`, 'application/pdf')] }));
    expect(snippet).not.toBeNull();
    expect(Array.from(snippet as string)).toHaveLength(140);
  });
});

/** A store with only what renderQuote reads: display names and each message's root. */
function storeWith(names: Record<string, string>, roots: Record<string, string> = {}): DemoStore {
  return {
    users: new Map(Object.entries(names).map(([id, displayName]) => [id, { displayName }])),
    chat: { extras: { threadRootId: (id: string) => roots[id] ?? null } },
  } as unknown as DemoStore;
}

function reader(hiddenThroughSeq: number): ConversationMemberRecord {
  return { orgId: 'org', userId: 'reader', lastReadSeq: 0, joinedOrder: 1, role: 'member', hiddenThroughSeq } as ConversationMemberRecord;
}

describe('renderQuote', () => {
  const quoted = record({
    id: '44444444-4444-4444-8444-444444444444',
    seq: 5,
    threadSeq: 5,
    body: 'the question',
    attachments: [att('a.png', 'image/png'), att('b.png', 'image/png')],
    createdAt: '2026-12-05T01:00:00.000Z',
  });

  it('renders every field for a reader whose cut is below the quoted message', () => {
    const store = storeWith({ [SENDER]: 'Ada' }, { [quoted.id]: '55555555-5555-4555-8555-555555555555' });
    expect(renderQuote(store, reader(4), quoted)).toEqual({
      messageId: quoted.id,
      isAvailable: true,
      senderId: SENDER,
      senderDisplayName: 'Ada',
      kind: 'text',
      snippet: 'the question',
      attachmentKind: 'image',
      attachmentCount: 2,
      seq: 5,
      threadRootId: '55555555-5555-4555-8555-555555555555',
      createdAt: '2026-12-05T01:00:00.000Z',
    });
  });

  it('marks a mixed attachment set as file and no attachments as null', () => {
    const store = storeWith({ [SENDER]: 'Ada' });
    const mixed = { ...quoted, attachments: [att('a.png', 'image/png'), att('b.pdf', 'application/pdf')] };
    expect(renderQuote(store, reader(0), mixed).attachmentKind).toBe('file');
    expect(renderQuote(store, reader(0), record({ body: 'plain', threadSeq: 1 })).attachmentKind).toBeNull();
  });

  it('is unavailable at the cut and for a reader with no roster row, with every field but isAvailable null', () => {
    const store = storeWith({ [SENDER]: 'Ada' });
    expect(renderQuote(store, reader(5), quoted)).toEqual(UNAVAILABLE_QUOTE);
    expect(renderQuote(store, undefined, quoted)).toEqual(UNAVAILABLE_QUOTE);
    expect(renderQuote(store, reader(0), undefined)).toEqual(UNAVAILABLE_QUOTE);
    expect(UNAVAILABLE_QUOTE).toEqual({
      messageId: null,
      isAvailable: false,
      senderId: null,
      senderDisplayName: null,
      kind: null,
      snippet: null,
      attachmentKind: null,
      attachmentCount: null,
      seq: null,
      threadRootId: null,
      createdAt: null,
    });
  });

  it('keeps the sender name after the sender has left, because the user record stays', () => {
    const store = storeWith({ [SENDER]: 'Ada Lovelace' });
    expect(renderQuote(store, reader(0), quoted).senderDisplayName).toBe('Ada Lovelace');
  });
});

describe('findQuoteTarget', () => {
  const fixture = async () => {
    const store = new DemoStore();
    const fetchFn = createDemoFetchWithStore(store, { capabilities: ['chat'], browserSession: false });
    const orgId = await store.contractFixtures().createOrg('Quote Org');
    const user = await store.contractFixtures().createUser({ orgId, role: 'member' });
    const token = `tok-${user.userId}`;
    store.createSession(token, user.userId, orgId);
    const cookie = `achilles_session=${token}`;
    const headers = (key: string) => ({ cookie, 'content-type': 'application/json', 'Idempotency-Key': key });
    const created = (await (
      await fetchFn('/v1/conversations', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'channel', name: 'quote-room', memberIds: [] }),
      })
    ).json()) as { id: string };
    let n = 0;
    const post = async (body: string, threadRootId?: string) => {
      n += 1;
      const res = await fetchFn(`/v1/conversations/${created.id}/messages`, {
        method: 'POST',
        headers: headers(`qt-${n}`),
        body: JSON.stringify(threadRootId ? { body, threadRootId } : { body }),
      });
      return (await res.json()) as { id: string; seq: number };
    };
    const top = await post('top');
    const reply = await post('reply', top.id);
    const other = await post('other top');
    const otherReply = await post('other reply', other.id);
    const conv = store.chat.conversations.get(created.id)!;
    const me = store.chat.findMember(conv, orgId, user.userId)!;
    return { store, conv, me, top, reply, other, otherReply };
  };

  it('lets a top-level send quote a top-level message only', async () => {
    const { store, conv, me, top, reply } = await fixture();
    expect(findQuoteTarget(store, conv, me, top.id, null)?.id).toBe(top.id);
    expect(findQuoteTarget(store, conv, me, reply.id, null)).toBeUndefined();
  });

  it('lets a thread reply quote its root or a reply of the same root, and nothing from another thread', async () => {
    const { store, conv, me, top, reply, other, otherReply } = await fixture();
    expect(findQuoteTarget(store, conv, me, top.id, top.id)?.id).toBe(top.id);
    expect(findQuoteTarget(store, conv, me, reply.id, top.id)?.id).toBe(reply.id);
    expect(findQuoteTarget(store, conv, me, otherReply.id, top.id)).toBeUndefined();
    expect(findQuoteTarget(store, conv, me, other.id, top.id)).toBeUndefined();
  });

  it('refuses an unknown id and a message hidden by the sender cut, with the same answer', async () => {
    const { store, conv, me, top, reply } = await fixture();
    expect(findQuoteTarget(store, conv, me, '66666666-6666-4666-8666-666666666666', null)).toBeUndefined();
    me.hiddenThroughSeq = top.seq;
    expect(findQuoteTarget(store, conv, me, top.id, null)).toBeUndefined();
    expect(findQuoteTarget(store, conv, me, reply.id, top.id)).toBeUndefined();
  });
});
