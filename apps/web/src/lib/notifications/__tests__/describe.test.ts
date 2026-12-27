import { describe, expect, it } from 'bun:test';
import { ArrowRightLeft, AtSign, Bell, MessageSquare, UserCheck } from 'lucide-react';
import type { ActorView, NotificationView } from '../../../components/notifications/types';
import { describeNotification, notificationIcon, notificationKindIcon } from '../describe';

function makeNotification(overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id: 'n-1',
    recipientId: 'u-1',
    kind: 'chat_dm',
    source: 'chat',
    actorId: 'a-1',
    target: { type: 'dm', id: 'dm-1', parentId: null },
    preview: 'Meet at 10?',
    count: 1,
    isRead: false,
    readAt: null,
    isSilent: false,
    isRestricted: false,
    occurredAt: '2026-12-04T08:30:00.000Z',
    createdAt: '2026-12-04T08:30:00.000Z',
    ...overrides,
  };
}

const ALICE: ActorView = { name: 'Alice Chen', avatarUrl: null };

describe('describeNotification', () => {
  it('describes chat_dm for single and multiple messages', () => {
    expect(describeNotification(makeNotification({ kind: 'chat_dm', count: 1 }), ALICE)).toEqual({
      title: 'Alice Chen sent you a message',
      body: 'Meet at 10?',
    });

    expect(describeNotification(makeNotification({ kind: 'chat_dm', count: 4 }), ALICE)).toEqual({
      title: 'Alice Chen sent you 4 messages',
      body: 'Meet at 10?',
    });
  });

  it('words a voice message by its length', () => {
    expect(
      describeNotification(makeNotification({ preview: 'Sent a file: Voice message 0.14.m4a' }), ALICE).body
    ).toBe('Voice message · 0:14');
  });

  it('describes chat_mention, chat_buzz, and unknown kinds generically', () => {
    expect(
      describeNotification(makeNotification({ kind: 'chat_mention' }), ALICE).title
    ).toBe('Alice Chen mentioned you');

    expect(
      describeNotification(makeNotification({ kind: 'chat_buzz' }), ALICE).title
    ).toBe('Alice Chen buzzed you');

    expect(
      describeNotification(makeNotification({ kind: 'task_assigned' }), ALICE).title
    ).toBe('Alice Chen sent you a notification');

    expect(
      describeNotification(makeNotification({ kind: 'something_new' }), ALICE)
    ).toEqual({
      title: 'Alice Chen sent you a notification',
      body: 'Meet at 10?',
    });
  });

  it('titles a workspace share with the sharer and keeps the preview as the body', () => {
    expect(
      describeNotification(
        makeNotification({ kind: 'workspace_share', preview: 'Q4 Product Launch Plan' }),
        ALICE
      )
    ).toEqual({
      title: 'Alice Chen shared a file with you',
      body: 'Q4 Product Launch Plan',
    });
  });

  it('titles the three docs kinds and keeps the server preview as the body', () => {
    const titles = ['docs_comment_mention', 'docs_comment_reply', 'docs_mention'].map((kind) =>
      describeNotification(makeNotification({ kind, preview: 'Rencana peluncuran' }), ALICE)
    );
    expect(titles).toEqual([
      { title: 'Alice Chen mentioned you in a comment', body: 'Rencana peluncuran' },
      { title: 'Alice Chen replied in a comment thread', body: 'Rencana peluncuran' },
      { title: 'Alice Chen mentioned you in a document', body: 'Rencana peluncuran' },
    ]);
  });

  it('titles call_missed from the caller and shows the server preview as the body', () => {
    expect(
      describeNotification(
        makeNotification({ kind: 'call_missed', source: 'calls', preview: 'Missed video call', count: 1 }),
        ALICE
      )
    ).toEqual({
      title: 'Missed call from Alice Chen',
      body: 'Missed video call',
    });
    expect(
      describeNotification(makeNotification({ kind: 'call_missed', source: 'calls', preview: null }), null)
    ).toEqual({
      title: 'Missed call from Someone',
      body: null,
    });
  });

  it('describes chat_thread_reply with the reply count, and chat_reaction', () => {
    expect(
      describeNotification(makeNotification({ kind: 'chat_thread_reply', count: 1 }), ALICE)
    ).toEqual({
      title: 'Alice Chen replied in a thread',
      body: 'Meet at 10?',
    });

    expect(
      describeNotification(makeNotification({ kind: 'chat_thread_reply', count: 3 }), ALICE)
    ).toEqual({
      title: '3 new replies in a thread',
      body: 'Meet at 10?',
    });

    expect(
      describeNotification(makeNotification({ kind: 'chat_reaction', preview: '👍 Ship it' }), ALICE)
    ).toEqual({
      title: 'Alice Chen reacted to your message',
      body: '👍 Ship it',
    });
  });

  it('describes chat_quote_reply with the replied-to-your-message title', () => {
    expect(
      describeNotification(
        makeNotification({
          kind: 'chat_quote_reply',
          target: { type: 'message', id: 'quote-1', parentId: 'conv-1' },
        }),
        ALICE
      )
    ).toEqual({
      title: 'Alice Chen replied to your message',
      body: 'Meet at 10?',
    });

    expect(
      describeNotification(makeNotification({ kind: 'chat_quote_reply' }), null).title
    ).toBe('Someone replied to your message');
  });

  it('falls back to Someone for the thread reply and reaction titles', () => {
    expect(
      describeNotification(makeNotification({ kind: 'chat_thread_reply' }), null).title
    ).toBe('Someone replied in a thread');

    expect(
      describeNotification(makeNotification({ kind: 'chat_reaction' }), { name: ' ', avatarUrl: null }).title
    ).toBe('Someone reacted to your message');
  });

  it('falls back to Someone when actor is null or has blank name', () => {
    expect(describeNotification(makeNotification({ kind: 'chat_mention' }), null)).toEqual({
      title: 'Someone mentioned you',
      body: 'Meet at 10?',
    });

    expect(
      describeNotification(
        makeNotification({ kind: 'chat_buzz' }),
        { name: '   ', avatarUrl: null }
      ).title
    ).toBe('Someone buzzed you');
  });

  it('masks title and body when isRestricted is true regardless of kind', () => {
    expect(
      describeNotification(
        makeNotification({ kind: 'chat_dm', count: 3, isRestricted: true, preview: 'Secret text' }),
        ALICE
      )
    ).toEqual({
      title: 'You no longer have access to this item',
      body: null,
    });

    expect(
      describeNotification(
        makeNotification({ kind: 'kind_from_the_future', isRestricted: true, preview: 'Hidden' }),
        ALICE
      )
    ).toEqual({
      title: 'You no longer have access to this item',
      body: null,
    });
  });
});

describe('describeNotification for a meeting invite', () => {
  it('reads as "{name} invited you to a meeting" with the title as the body', () => {
    const invite = {
      id: 'n-1',
      recipientId: 'u-1',
      kind: 'meeting_invited',
      source: 'calls',
      actorId: 'u-2',
      target: { type: 'meeting', id: 'm-1', parentId: null },
      preview: 'Budget sign-off',
      count: 1,
      isRead: false,
      readAt: null,
      isSilent: false,
      isRestricted: false,
      occurredAt: '2026-12-09T10:00:00.000Z',
      createdAt: '2026-12-09T10:00:00.000Z',
    } as NotificationView;
    expect(describeNotification(invite, { id: 'u-2', name: 'Jordan Lee' } as ActorView)).toEqual({
      title: 'Jordan Lee invited you to a meeting',
      body: 'Budget sign-off',
    });
  });
});

describe('describeNotification for work kinds', () => {
  it('describes work_assigned, work_mention, work_comment (single & grouped), and work_status', () => {
    expect(
      describeNotification(
        makeNotification({ kind: 'work_assigned', source: 'work', preview: 'WRK-1 Ship it' }),
        ALICE
      )
    ).toEqual({
      title: 'Alice Chen assigned you a work item',
      body: 'WRK-1 Ship it',
    });

    expect(
      describeNotification(
        makeNotification({ kind: 'work_mention', source: 'work', preview: 'WRK-1: Look here' }),
        ALICE
      )
    ).toEqual({
      title: 'Alice Chen mentioned you on a work item',
      body: 'WRK-1: Look here',
    });

    expect(
      describeNotification(
        makeNotification({ kind: 'work_comment', source: 'work', count: 1, preview: 'WRK-1: Ready' }),
        ALICE
      )
    ).toEqual({
      title: 'Alice Chen commented on a work item',
      body: 'WRK-1: Ready',
    });

    expect(
      describeNotification(
        makeNotification({ kind: 'work_comment', source: 'work', count: 3, preview: 'WRK-1: Latest' }),
        ALICE
      )
    ).toEqual({
      title: '3 new comments on a work item',
      body: 'WRK-1: Latest',
    });

    expect(
      describeNotification(
        makeNotification({ kind: 'work_status', source: 'work', preview: 'WRK-1 Ship it: In progress' }),
        ALICE
      )
    ).toEqual({
      title: 'Alice Chen changed the status of a work item',
      body: 'WRK-1 Ship it: In progress',
    });
  });

  it('maps each work notification kind to its dedicated icon and falls back to Bell', () => {
    expect(notificationKindIcon('work_assigned')).toBe(UserCheck);
    expect(notificationKindIcon('work_mention')).toBe(AtSign);
    expect(notificationKindIcon('work_comment')).toBe(MessageSquare);
    expect(notificationKindIcon('work_status')).toBe(ArrowRightLeft);
    expect(notificationKindIcon('chat_dm')).toBeNull();
    expect(notificationIcon('work_assigned')).toBe(UserCheck);
    expect(notificationIcon('unknown_kind')).toBe(Bell);
  });
});
