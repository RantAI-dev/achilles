import { describe, expect, it } from 'bun:test';
import type { Conversation } from '../../../api/clients/chat';
import {
  formatConversationListTime,
  formatConversationPreview,
  formatDaySeparatorLabel,
  formatUnreadBadge,
} from '../chatHelpers';

const SELF = '0193b2c4-0000-7000-8000-0000000000a1';
const OTHER = '0193b2c4-0000-7000-8000-0000000000b2';

function makeConv(over: Partial<Conversation> = {}): Conversation {
  const at = '2026-12-04T09:15:00.000Z';
  return {
    id: '0193b2c4-0000-7000-8000-00000000c001',
    kind: 'channel',
    name: 'Product Team',
    description: 'Product updates',
    peer: null,
    hasExternalGuests: false,
    memberCount: 3,
    lastSeq: 5,
    lastReadSeq: 5,
    unreadCount: 0,
    lastMessageAt: at,
    lastMessage: {
      id: '0193b2c4-0000-7000-8000-00000000m001',
      seq: 5,
      senderId: OTHER,
      senderDisplayName: 'Maya Patel',
      body: 'Shipped the mockup',
      attachmentCount: 0,
      createdAt: at,
      threadRootId: null,
      kind: 'text',
    },
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

describe('formatConversationPreview', () => {
  it('shows a system sentence without a sender prefix, even when the viewer is its actor', () => {
    const conv = makeConv({
      lastMessage: {
        id: 'm-sys',
        seq: 6,
        senderId: SELF,
        senderDisplayName: 'Alex Morgan',
        body: 'Alex Morgan removed Sam Rivera.',
        attachmentCount: 0,
        createdAt: '2026-12-04T09:20:00.000Z',
        threadRootId: null,
        kind: 'system',
      },
    });
    expect(formatConversationPreview(conv, SELF)).toBe('Alex Morgan removed Sam Rivera.');
  });

  it('prefixes the first name of the sender in channels and omits it in DMs', () => {
    const channel = makeConv({ kind: 'channel' });
    expect(formatConversationPreview(channel, SELF)).toBe('Maya: Shipped the mockup');

    const dm = makeConv({ kind: 'dm', name: null, peer: { userId: OTHER, displayName: 'Maya Patel' } });
    expect(formatConversationPreview(dm, SELF)).toBe('Shipped the mockup');
  });

  it('uses "You: " prefix for own messages in channels and DMs', () => {
    const ownChannel = makeConv({
      kind: 'channel',
      lastMessage: {
        id: 'm1',
        seq: 5,
        senderId: SELF,
        senderDisplayName: 'Alex Morgan',
        body: 'Looks good',
        attachmentCount: 0,
        createdAt: '2026-12-04T09:15:00.000Z',
        threadRootId: null,
        kind: 'text',
      },
    });
    expect(formatConversationPreview(ownChannel, SELF)).toBe('You: Looks good');

    const ownDm = makeConv({ ...ownChannel, kind: 'dm', name: null });
    expect(formatConversationPreview(ownDm, SELF)).toBe('You: Looks good');
  });

  it('formats attachment-only previews with the notification wording', () => {
    const attChannel = makeConv({
      kind: 'channel',
      lastMessage: {
        id: 'm2',
        seq: 6,
        senderId: OTHER,
        senderDisplayName: 'Jordan Lee',
        body: '',
        attachmentCount: 2,
        attachmentPreview: 'Sent 2 files',
        createdAt: '2026-12-04T09:15:00.000Z',
        threadRootId: null,
        kind: 'text',
      },
    });
    expect(formatConversationPreview(attChannel, SELF)).toBe('Jordan: Sent 2 files');

    const ownAttDm = makeConv({
      kind: 'dm',
      lastMessage: {
        id: 'm3',
        seq: 7,
        senderId: SELF,
        senderDisplayName: 'Alex Morgan',
        body: '',
        attachmentCount: 1,
        attachmentPreview: 'Sent a file: plan.pdf',
        createdAt: '2026-12-04T09:15:00.000Z',
        threadRootId: null,
        kind: 'text',
      },
    });
    expect(formatConversationPreview(ownAttDm, SELF)).toBe('You: Sent a file: plan.pdf');
  });
});

describe('formatConversationListTime and formatDaySeparatorLabel', () => {
  const now = new Date('2026-12-04T12:00:00.000Z');

  it('formats list row time as HH:mm today, weekday within 7 days, else short date', () => {
    expect(formatConversationListTime('2026-12-04T09:30:00.000Z', 'UTC', now)).toBe('09:30');
    expect(formatConversationListTime('2026-12-02T09:30:00.000Z', 'UTC', now)).toBe('Wed');
    expect(formatConversationListTime('2026-11-20T09:30:00.000Z', 'UTC', now)).toBe('20 Nov');
  });

  it('formats day separator as Today, Yesterday, weekday within 7 days, else d MMM yyyy', () => {
    expect(formatDaySeparatorLabel('2026-12-04', 'UTC', now)).toBe('Today');
    expect(formatDaySeparatorLabel('2026-12-03', 'UTC', now)).toBe('Yesterday');
    expect(formatDaySeparatorLabel('2026-12-01', 'UTC', now)).toBe('Tuesday');
    expect(formatDaySeparatorLabel('2026-11-20', 'UTC', now)).toBe('20 Nov 2026');
  });
});

describe('formatUnreadBadge', () => {
  it('caps counts above 99 as 99+', () => {
    expect(formatUnreadBadge(1)).toBe('1');
    expect(formatUnreadBadge(99)).toBe('99');
    expect(formatUnreadBadge(100)).toBe('99+');
  });
});

describe('formatConversationPreview for call system messages', () => {
  const CALLER = '0193b2c4-0000-7000-8000-00000000a1c1';
  const CALLEE = '0193b2c4-0000-7000-8000-00000000b2c2';

  function systemPreview(system: Record<string, unknown> | null, body: string, convOver: Partial<Conversation> = {}) {
    return makeConv({
      kind: 'dm',
      name: null,
      ...convOver,
      lastMessage: {
        id: 'm-call',
        seq: 7,
        senderId: CALLER,
        senderDisplayName: 'Priya Shah',
        body,
        attachmentCount: 0,
        createdAt: '2026-12-08T09:04:12.000Z',
        threadRootId: null,
        kind: 'system',
        system,
      } as unknown as Conversation['lastMessage'],
    });
  }

  it('shows the caller "No answer" for a missed call, not the server body', () => {
    const conv = systemPreview(
      { type: 'call_missed', actorId: CALLER, userIds: [], mediaKind: 'audio' },
      'Missed audio call from Priya Shah.'
    );
    expect(formatConversationPreview(conv, CALLER)).toBe('No answer to your audio call');
  });

  it('shows the callee "You missed" for a missed call', () => {
    const conv = systemPreview(
      { type: 'call_missed', actorId: CALLER, userIds: [], mediaKind: 'video' },
      'Missed video call from Priya Shah.'
    );
    expect(formatConversationPreview(conv, CALLEE)).toBe('You missed a video call');
  });

  it('shows the caller "declined" and the callee "You declined" for a declined call', () => {
    const conv = systemPreview(
      { type: 'call_declined', actorId: CALLER, userIds: [], mediaKind: 'audio' },
      'Declined audio call from Priya Shah.'
    );
    expect(formatConversationPreview(conv, CALLER)).toBe('Audio call declined');
    expect(formatConversationPreview(conv, CALLEE)).toBe('You declined an audio call');
  });

  it('keeps the body of a members_added system message', () => {
    const conv = systemPreview(
      { type: 'members_added', actorId: CALLER, userIds: [CALLEE] },
      'Priya Shah added Sam Rivera.'
    );
    expect(formatConversationPreview(conv, CALLEE)).toBe('Priya Shah added Sam Rivera.');
  });

  it('keeps the body of a call system message whose payload is missing (old cache)', () => {
    const conv = systemPreview(null, 'Missed audio call from Priya Shah.');
    expect(formatConversationPreview(conv, CALLEE)).toBe('Missed audio call from Priya Shah.');
  });
});
