// W2-1 acceptance (PR3a, behaviours W1-W6): composer mention pruning, mention range
// highlighting, and pending buzz list reducers. Written before the build; do not edit to make
// them pass.
import { describe, expect, it } from 'bun:test';
import { mentionRanges, pruneMentions } from '../state/mentions';
import { applyBuzzAcknowledged, applyBuzzed, dropConversation } from '../state/pendingBuzzes';

interface PendingBuzz {
  buzzId: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  preview: string | null;
  createdAt: string;
}

const VIEWER = '0193b2c4-0000-7000-8000-0000000000a1';
const OTHER = '0193b2c4-0000-7000-8000-0000000000b2';
const THIRD = '0193b2c4-0000-7000-8000-0000000000c3';
const CONV_1 = '0193b2c4-0000-7000-8000-00000000c001';
const CONV_2 = '0193b2c4-0000-7000-8000-00000000c002';

describe('W1: pruneMentions(text, picked)', () => {
  it('keeps picked ids whose @displayName occurs in text, in pick order and deduplicated', () => {
    const picked = [
      { userId: OTHER, displayName: 'Bob Lee' },
      { userId: THIRD, displayName: 'Alice' },
      { userId: OTHER, displayName: 'Bob Lee' },
      { userId: '0193b2c4-0000-7000-8000-0000000000d4', displayName: 'Cara' },
    ];
    expect(pruneMentions('Hey @Alice and @Bob Lee, check this', picked)).toEqual([OTHER, THIRD]);
  });

  it('drops all ids when their @displayName was edited out', () => {
    expect(
      pruneMentions('Hello team', [{ userId: OTHER, displayName: 'Bob Lee' }])
    ).toEqual([]);
  });
});

describe('W2: mentionRanges(body, mentionUserIds, hasMentionAll, nameOf)', () => {
  const names: Record<string, string> = {
    [VIEWER]: 'Alex',
    [OTHER]: 'Alex Morgan',
    [THIRD]: 'Sam Rivera',
  };
  const nameOf = (id: string) => names[id] ?? null;

  it('matches listed names and @all only when enabled, sorted by start', () => {
    const body = 'Hi @Sam Rivera and @all, please check with @Alex';
    expect(mentionRanges(body, [THIRD, VIEWER], true, nameOf)).toEqual([
      { start: 3, end: 14, userId: THIRD },
      { start: 19, end: 23, userId: null },
      { start: 43, end: 48, userId: VIEWER },
    ]);

    expect(mentionRanges(body, [THIRD, VIEWER], false, nameOf)).toEqual([
      { start: 3, end: 14, userId: THIRD },
      { start: 43, end: 48, userId: VIEWER },
    ]);
  });

  it('prefers longest name first when two names share a prefix and ignores unlisted names', () => {
    const body = '@Alex Morgan and @Alex and @Sam Rivera';
    expect(mentionRanges(body, [VIEWER, OTHER], false, nameOf)).toEqual([
      { start: 0, end: 12, userId: OTHER },
      { start: 17, end: 22, userId: VIEWER },
    ]);
  });

  it('ignores ids whose nameOf returns null', () => {
    expect(mentionRanges('hi @Unknown', ['0193b2c4-0000-7000-8000-0000000000ff'], false, nameOf)).toEqual([]);
  });
});

describe('W3-W6: pendingBuzzes reducers', () => {
  const buzz1: PendingBuzz = {
    buzzId: '0193b2c4-0000-7000-8000-00000000b001',
    conversationId: CONV_1,
    messageId: '0193b2c4-0000-7000-8000-00000000m001',
    senderId: OTHER,
    preview: 'older',
    createdAt: '2026-12-04T10:00:00.000Z',
  };

  it('W3: applyBuzzed adds an entry for the viewer newest first and ignores duplicates', () => {
    const ev = {
      conversationId: CONV_2,
      messageId: '0193b2c4-0000-7000-8000-00000000m002',
      senderId: THIRD,
      buzzId: '0193b2c4-0000-7000-8000-00000000b002',
      recipientId: VIEWER,
      preview: 'newer',
      createdAt: '2026-12-04T10:05:00.000Z',
    };
    const next = applyBuzzed([buzz1], ev, VIEWER);
    expect(next).toEqual([
      {
        buzzId: ev.buzzId,
        conversationId: CONV_2,
        messageId: ev.messageId,
        senderId: THIRD,
        preview: 'newer',
        createdAt: '2026-12-04T10:05:00.000Z',
      },
      buzz1,
    ]);
    expect(applyBuzzed(next, ev, VIEWER)).toBe(next);
  });

  it('W4: applyBuzzAcknowledged removes the matching buzzId only for the viewer', () => {
    const list = [buzz1];
    const ackOther = {
      conversationId: CONV_1,
      messageId: buzz1.messageId,
      buzzId: buzz1.buzzId,
      userId: OTHER,
      acknowledgedAt: '2026-12-04T10:06:00.000Z',
    };
    expect(applyBuzzAcknowledged(list, ackOther, VIEWER)).toBe(list);

    const ackViewer = { ...ackOther, userId: VIEWER };
    expect(applyBuzzAcknowledged(list, ackViewer, VIEWER)).toEqual([]);
  });

  it('W5: dropConversation removes only that conversation entries', () => {
    const buzz2: PendingBuzz = { ...buzz1, buzzId: '0193b2c4-0000-7000-8000-00000000b002', conversationId: CONV_2 };
    const list = [buzz2, buzz1];
    expect(dropConversation(list, CONV_1)).toEqual([buzz2]);
  });

  it('W6: all three return the exact same array instance when nothing changes', () => {
    const list = [buzz1];
    const notForViewer = {
      conversationId: CONV_1,
      messageId: buzz1.messageId,
      senderId: THIRD,
      buzzId: '0193b2c4-0000-7000-8000-00000000b999',
      recipientId: OTHER,
      preview: 'nope',
      createdAt: '2026-12-04T10:05:00.000Z',
    };
    expect(applyBuzzed(list, notForViewer, VIEWER)).toBe(list);
    expect(
      applyBuzzAcknowledged(
        list,
        {
          conversationId: CONV_1,
          messageId: buzz1.messageId,
          buzzId: '0193b2c4-0000-7000-8000-00000000b999',
          userId: VIEWER,
          acknowledgedAt: '2026-12-04T10:06:00.000Z',
        },
        VIEWER
      )
    ).toBe(list);
    expect(dropConversation(list, CONV_2)).toBe(list);
  });
});
