import { describe, expect, it } from 'bun:test';
import type { Message } from '../../../api/clients/chat';
import type { DaySection } from '../state/messageGroups';
import { firstUnreadId, splitRunAt } from '../state/unreadStart';

const ME = 'me';
const msg = (seq: number, senderId = 'jordan') => ({ id: `m${seq}`, seq, senderId }) as Message;

describe('firstUnreadId', () => {
  it('finds the first message after the read cursor, skipping own ones', () => {
    const list = [msg(1), msg(2, ME), msg(3)];
    expect(firstUnreadId(list, { after: 0, through: 3 }, ME, false)).toBe('m1');
    expect(firstUnreadId(list, { after: 1, through: 3 }, ME, false)).toBe('m3');
  });

  it('marks nothing when the room opened fully read, whatever arrives later', () => {
    expect(firstUnreadId([msg(1), msg(2)], { after: 1, through: 1 }, ME, false)).toBeNull();
  });

  it('waits for history when the start of the unread span is not loaded', () => {
    expect(firstUnreadId([msg(5), msg(6)], { after: 3, through: 6 }, ME, true)).toBeNull();
    expect(firstUnreadId([msg(3), msg(5)], { after: 3, through: 6 }, ME, true)).toBe('m5');
  });
});

describe('splitRunAt', () => {
  it('starts a new run at the message and leaves the other runs alone', () => {
    const sections = [
      { dayKey: 'd', runs: [{ senderId: 'jordan', isSelf: false, messages: [msg(1), msg(2), msg(3)] }] },
    ] as DaySection[];
    expect(splitRunAt(sections, 'm2')[0].runs.map((r) => r.messages.map((m) => m.id))).toEqual([['m1'], ['m2', 'm3']]);
    expect(splitRunAt(sections, 'm1')[0].runs).toHaveLength(1);
    expect(splitRunAt(sections, null)).toBe(sections);
  });
});
