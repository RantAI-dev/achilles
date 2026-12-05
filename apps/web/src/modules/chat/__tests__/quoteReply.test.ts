import { describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { Message } from '../../../api/clients/chat';
import { chatKeys } from '../../../api/queries/chatKeys';
import {
  attachmentSnippet,
  findQuotedMessage,
  quotedSummaryFromMessage,
  quoteReplyTargetFor,
  quoteSnippetFor,
} from '../state/quoteReply';
import { isImageContentType } from '../chatHelpers';
import { EMPTY_LOG, mergeLatest, type MessageLog } from '../state/messageLog';

const AT = '2026-12-04T10:00:00.000Z';

function makeMsg(over: Partial<Message> = {}): Message {
  return {
    id: 'm-1',
    conversationId: 'c1',
    seq: 3,
    senderId: 'u-alice',
    kind: 'text',
    body: 'A  multi\nline \t body ',
    attachments: [],
    createdAt: AT,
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
    quotedMessage: null,
    ...over,
  };
}

describe('quote snippets', () => {
  it('collapses the body onto one line and trims it', () => {
    expect(quoteSnippetFor(makeMsg())).toBe('A multi line body');
  });

  it('falls back to the attachment wording when the body is blank', () => {
    const att = (contentType: string, filename: string) => ({
      blobId: 'b',
      contentType,
      filename,
      sizeBytes: 1,
    });
    expect(quoteSnippetFor(makeMsg({ body: '', attachments: [att('text/plain', 'notes.txt')] }))).toBe(
      'Sent a file: notes.txt'
    );
    expect(quoteSnippetFor(makeMsg({ body: '', attachments: [att('image/png', 'x.png')] }))).toBe(
      'Sent an image'
    );
    expect(
      quoteSnippetFor(
        makeMsg({
          body: '',
          attachments: [att('image/png', 'a.png'), att('image/jpeg', 'b.jpg')],
        })
      )
    ).toBe('Sent 2 images');
    expect(
      quoteSnippetFor(
        makeMsg({
          body: '',
          attachments: [att('text/plain', 'a.txt'), att('application/pdf', 'b.pdf')],
        })
      )
    ).toBe('Sent 2 files');
    expect(attachmentSnippet([])).toBe('');
  });

  it('classifies attachment types through the one shared image predicate', () => {
    // The same helper answers for the bubble rendering and the snippet wording (review dedup).
    expect(isImageContentType(' IMAGE/PNG ')).toBe(true);
    expect(isImageContentType('Image/Jpeg')).toBe(true);
    expect(isImageContentType('application/pdf')).toBe(false);
  });
});

describe('quoteReplyTargetFor', () => {
  it('names the sender and keeps the message id', () => {
    const target = quoteReplyTargetFor(makeMsg(), (id) => (id === 'u-alice' ? 'Alice Chen' : ''));
    expect(target).toEqual({
      messageId: 'm-1',
      senderName: 'Alice Chen',
      snippet: 'A multi line body',
    });
  });
});

describe('quotedSummaryFromMessage', () => {
  it('builds the available shape with the attachment kind folded up', () => {
    const summary = quotedSummaryFromMessage(
      makeMsg({
        attachments: [
          { blobId: 'b1', contentType: 'image/png', filename: 'a.png', sizeBytes: 1 },
          { blobId: 'b2', contentType: 'image/jpeg', filename: 'b.jpg', sizeBytes: 1 },
        ],
      })
    );
    expect(summary).toMatchObject({
      messageId: 'm-1',
      isAvailable: true,
      senderId: 'u-alice',
      kind: 'text',
      attachmentKind: 'image',
      attachmentCount: 2,
      seq: 3,
      threadRootId: null,
    });
  });

  it('returns the unavailable shape when the target message is missing', () => {
    const summary = quotedSummaryFromMessage(null);
    expect(summary.isAvailable).toBe(false);
    expect(summary.messageId).toBeNull();
    expect(summary.snippet).toBeNull();
  });
});

describe('findQuotedMessage', () => {
  it('finds the target in the main log, a thread log, or the single-message cache', () => {
    const queryClient = new QueryClient();
    const epoch = 0;
    const mainMsg = makeMsg({ id: 'm-main', seq: 1 });
    queryClient.setQueryData<MessageLog>(
      chatKeys.messages(epoch, 'c1'),
      mergeLatest(EMPTY_LOG, [mainMsg], null)
    );
    const threadReply = makeMsg({ id: 'm-reply', seq: 2, threadRootId: 'm-root' });
    queryClient.setQueryData(['chat', epoch, 'thread', 'c1', 'm-root'], {
      rootId: 'm-root',
      replies: [threadReply],
      olderCursor: null,
      hasOlder: false,
      loaded: true,
    });
    const single = makeMsg({ id: 'm-single', seq: 4 });
    queryClient.setQueryData(['chat', epoch, 'message', 'c1', 'm-single'], single);

    expect(findQuotedMessage(queryClient, epoch, 'c1', 'm-main')?.id).toBe('m-main');
    expect(findQuotedMessage(queryClient, epoch, 'c1', 'm-reply')?.id).toBe('m-reply');
    expect(findQuotedMessage(queryClient, epoch, 'c1', 'm-single')?.id).toBe('m-single');
    expect(findQuotedMessage(queryClient, epoch, 'c1', 'm-gone')).toBeNull();
  });
});
